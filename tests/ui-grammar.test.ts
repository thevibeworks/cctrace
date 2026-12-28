import { describe, test, expect } from "bun:test";
import { parseFragment } from "parse5";
import { renderSnapshot, verifySnapshot, getLiveHtml } from "../src/ui";
import { getDashboardHtml } from "../src/dashboard";
import { parseTraceText, type TraceParseStats } from "../src/history";
import { bootSnapshotPage, bootPage } from "./dom-stub";
import { pairEndMs } from "../src/replay";
import type { TracePair } from "../src/types";
import { createLiveBodies } from "../src/live-bodies";
import { wireTables } from "../src/clients";

// The snapshot page builds its DOM as innerHTML strings from captured wire
// content — content we do not control. These tests render hostile captures
// through the real page script and grammar-check every generated fragment
// with a spec-compliant parser. Two real-world regressions anchor them:
//   - fmtCost's "<$0.0001" reached innerHTML unescaped (raw '<' in markup)
//   - ANSI escapes in captured terminal output ([1m) are HTML parse
//     errors and rendered as garbled "[1m" text

const SESSION = JSON.stringify({ session_id: "aaaabbbb-cccc-dddd-eeee-ffff00001111" });

function msgPair(id: string, over: Record<string, unknown> = {}): TracePair {
  return {
    id,
    request: {
      timestamp: 1000 + Number(id.replace(/\D/g, "") || 0),
      method: "POST",
      url: "https://api.anthropic.com/v1/messages",
      headers: {},
      body: {
        model: "claude-opus-4-6",
        stream: false,
        metadata: { user_id: SESSION },
        messages: [{ role: "user", content: "hi" }],
        ...(over.reqBody as Record<string, unknown> | undefined),
      },
    },
    response: {
      timestamp: 1002 + Number(id.replace(/\D/g, "") || 0),
      status: 200,
      headers: {},
      body: {
        model: "claude-opus-4-6",
        content: [{ type: "text", text: "hello" }],
        usage: { input_tokens: 100, output_tokens: 50 },
        stop_reason: "end_turn",
        ...(over.resBody as Record<string, unknown> | undefined),
      },
    },
    duration: 2000,
    loggedAt: "x",
  } as unknown as TracePair;
}

const HOSTILE: TracePair[] = [
  // tiny usage -> pairCost total < $0.0001 -> fmtCost returns "<$0.0001"
  msgPair("p1", { resBody: { usage: { input_tokens: 1, output_tokens: 1 } } }),
  // ANSI SGR + bare control chars in conversation content
  msgPair("p2", {
    reqBody: {
      messages: [
        { role: "user", content: "stdout: [1mBold[22m and bell  and esc ." },
        { role: "assistant", content: "reply [31mred[0m" },
        { role: "user", content: "also </script><script>alert(1)</script> and <img src=x onerror=alert(2)>" },
      ],
    },
    resBody: { usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900 } },
  }),
  // weird but present fields
  msgPair("p3", {
    resBody: { model: "<weird>&model[1m", stop_reason: "\"quoted\"" },
  }),
];

function allRoutes(page: ReturnType<typeof bootSnapshotPage>, pairs: TracePair[]) {
  page.goto("#/requests");
  for (const p of pairs) page.goto("#/p/" + encodeURIComponent(p.id));
  page.goto("#/session");
  const links = [...page.els["threads"].innerHTML.matchAll(/#\/session\/([^"]+)"/g)].map((m) => m[1]!);
  // every thread, and every address the outline prints
  const keys = [...new Set(links.map((l) => l.replace(/\/~.*$/, "")))];
  for (const l of links) page.goto("#/session/" + l);
  for (const k of keys) page.goto("#/session/" + k);
  page.goto("#/context");
  for (const k of keys) page.goto("#/context/" + k);
}

// One tool step and its answer, on the thread msgPair("p1") opens.
function loopPairWithTool(): TracePair {
  return msgPair("p7", {
    reqBody: { messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "tool_use", name: "Bash", id: "t1", input: { command: "bun test" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ] },
    resBody: { content: [{ type: "text", text: "all green" }] },
  });
}

// Click a node of the context graph, the way the page's own delegated
// listener sees it.
function pickNode(page: ReturnType<typeof bootSnapshotPage>, key: string) {
  const node = { dataset: { cxnode: key } };
  const target = { closest: (sel: string) => (sel.includes("[data-cxnode]") ? node : null) };
  for (const f of page.els["context-view"].listeners.click || []) f({ target, preventDefault() {}, stopPropagation() {} });
}

function fragmentErrors(page: ReturnType<typeof bootSnapshotPage>): string[] {
  const out: string[] = [];
  for (const f of page.fragments) {
    parseFragment(f.html, {
      onParseError: (e: { code: string; startOffset: number }) => {
        out.push(
          `[${f.route}] #${f.id} ${e.code}: ...${f.html.slice(Math.max(0, e.startOffset - 60), e.startOffset + 60)}...`,
        );
      },
    });
  }
  return out;
}

describe("live page boot", () => {
  test("live folding releases old bodies and replay loads its historical anchor", async () => {
    const first = msgPair("p1");
    const second = msgPair("p2", { reqBody: { messages: [
      { role: "user", content: "hi" }, { role: "assistant", content: "hello" },
      { role: "user", content: "newer question" },
    ] } });
    const requested: string[] = [];
    const page = bootPage(getLiveHtml({ liveBodies: "folded" }), { fetch: async (url) => {
      if (url.startsWith("/api/pair/")) { requested.push(url); return { ok: true, json: async () => structuredClone(first) }; }
      return new Promise(() => {});
    } });
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [first] }) });
    const bodies = createLiveBodies(Infinity, wireTables());
    const a = structuredClone(first), b = structuredClone(second);
    bodies.add(a);
    const changed = bodies.add(b);
    ws.onmessage!({ data: JSON.stringify({ type: "fold", requests: changed.map(p => ({ id: p.id, body: p.request.body, callInfo: (p as any)._ci })) }) });
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: b }) });
    page.goto("#/p/p1");
    expect(page.els.detail.innerHTML).toContain("load the original");
    page.goto("#/session/aaaabbbb/@p1");
    expect(page.els.convo.innerHTML).toContain("Loading this moment");
    await Bun.sleep(20);
    expect(requested).toEqual(["/api/pair/p1"]);
    expect(page.els.convo.innerHTML).toContain("hello");
    expect(page.els.convo.innerHTML).not.toContain("newer question");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });
  test("a context deep link defers hidden request rows and builds them when opened", () => {
    const page = bootPage(getLiveHtml({ mode: "view" }), { hash: "#/context" });
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: msgPair("p2") }) });
    expect(page.fragments.filter(f => f.id === "pairs").length).toBe(0);
    expect(page.els["context-view"].innerHTML).toContain("cx-ov");
    page.goto("#/p/p2");
    expect(page.fragments.filter(f => f.id === "pairs").length).toBeGreaterThan(0);
    expect(page.els["detail"].innerHTML).toContain("p2");
    expect(page.errors).toEqual([]);
  });

  test("large streams render a bounded page and search beyond that page", () => {
    const messages = Array.from({ length: 260 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: i === 258 ? "needle beyond the first page" : "Message " + i,
    }));
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1", { reqBody: { messages } })]));
    page.goto("#/context/=stream");
    const html = page.els["context-view"].innerHTML;
    expect((html.match(/class="tj-row /g) || []).length).toBe(200);
    expect(html).toContain('aria-label="Next records"');
    expect(html).toContain("Page 1 of 2");
    const search = page.els["tj-search"];
    search.value = "needle beyond";
    for (const listener of [...(search.listeners.input || [])]) listener({});
    expect(page.els["context-view"].innerHTML).toContain("needle beyond the first page");
    expect((page.els["context-view"].innerHTML.match(/class="tj-row /g) || []).length).toBe(1);
    expect(page.errors).toEqual([]);
  });
  // 0.25.0 shipped IS_VIEW reading META.mode ABOVE `const META` — a temporal
  // dead zone that killed every live page at load. Snapshot boots never caught
  // it: IS_SNAPSHOT short-circuits the read. These boots execute the
  // NON-snapshot script path, where declaration order actually runs.
  test("a live capture page boots, connects, and ingests ws frames cleanly", () => {
    const page = bootPage(getLiveHtml({}));
    expect(page.errors).toEqual([]);
    const ws = page.sockets[0]!;
    ws.onopen!({});
    expect(page.els["status"].textContent).toBe("live");
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: msgPair("p2") }) });
    page.goto("#/session");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.els["convo"].innerHTML).toContain("hello");
  });

  test("session turns carry wall-clock: asks show the time they were sent, steps show how long they took", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1"), loopPairWithTool()] }) });
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    // The ask's clock is inherited from the request that carried it (epoch
    // fixture: the rendered time is TZ-dependent, so match the shape).
    expect(convo).toMatch(/<div class="ask"><time class="mono" title="\d{4}-\d{2}-\d{2} [\d:]+">\d{2}:\d{2}<\/time>/);
    // A final answer closes with what the ask came to, a step ends in its time.
    expect(convo).toMatch(/class="receipt"[^>]*><span>2 steps · 1 tool call · 8\.0s · \$/);
    expect(convo).toMatch(/class="w-time">[\d.]+s</);
    // The outline names the ask's wall-clock in its hover.
    expect(page.els["threads"].innerHTML).toMatch(/\nasked: \d{2}-\d{2} \d{2}:\d{2}\n/);
  });

  // 0.39.0 moved the live trace to /trace and turned the root into a
  // redirect to the dashboard: a switcher row still pointing at the sibling's
  // root would bounce you off the trace view you just clicked toward.
  test("the instance switcher links siblings at their /trace, by what they are about", async () => {
    const others = [{ id: "b", port: 8723, project: "other", client: "codex", pid: 42, sessionId: "abcdef01-2222-3333-4444-555555555555",
      firstPrompt: '<pasted_content id="1"> why is <b>this</b> slow </pasted_content>' }];
    const page = bootPage(getLiveHtml({}), {
      hostname: "host.example",
      fetch: (url) => url === "/api/instances"
        ? Promise.resolve({ json: () => Promise.resolve(others) })
        : new Promise(() => {}),
    });
    await new Promise((r) => setTimeout(r, 0)); // let the poll's promise chain settle
    const html = page.els["inst"].innerHTML;
    expect(html).toContain('href="http://host.example:8723/trace"');
    expect(html).not.toContain('href="http://host.example:8723/"');
    expect(html).toContain("1 other live run<");
    // the row's name is the prompt without its wrapper, the project trails it
    expect(html).toContain('<span class="mi-l">why is this slow</span><span class="mi-r">other</span>');
    // the menu's all-runs row is static chrome, beside the list
    expect(getLiveHtml({})).toContain('id="dash-link" href="/dashboard"');
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a view page boots as a document: status saved, no auto-tail", () => {
    const page = bootPage(getLiveHtml({ mode: "view" }));
    expect(page.errors).toEqual([]);
    expect(page.els["status"].textContent).toBe("saved");
    expect(page.els["autoscroll"].classList.contains("active")).toBe(false);
  });

  test("a slice deep link (@a..b) enters replay with the window set", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1"), msgPair("p2"), msgPair("p3")] }) });
    page.goto("#/session/aaaabbbb/@p1..p2");
    expect(page.errors).toEqual([]);
    expect(page.els["rp-slice"].style.display).toBe("block");
    expect(page.els["rp-slice-chip"].innerHTML).toContain("2 requests");
    expect(page.els["rp-slice-chip"].innerHTML).toContain("export");
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a tail page behaves live: status 'tail', the status bar reads off the wire", () => {
    const page = bootPage(getLiveHtml({ mode: "tail" }));
    expect(page.errors).toEqual([]);
    const ws = page.sockets[0]!;
    ws.onopen!({});
    expect(page.els["status"].textContent).toBe("tail");
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    const bar = page.els["pulse"].innerHTML;
    // nothing in flight, the last reply ended on end_turn: idle, counting
    expect(bar).toContain('class="p-slot p-state p-idle"');
    expect(bar).toContain(">Idle<");
    expect(bar).not.toContain("Last response");
    expect(bar).not.toContain("p-verb");
  });

  // The status bar states what the session is DOING, from the wire: a
  // forwarded call with no pair yet is in flight; a reply that stopped on
  // tool_use with nothing since is waiting on tools.
  test("an open start puts the bar in flight; a tool_use stop makes it wait on tools", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    const toolStop = msgPair("p1", { resBody: { stop_reason: "tool_use" } });
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [toolStop] }) });
    expect(page.els["pulse"].innerHTML).toContain("Running tools");
    ws.onmessage!({ data: JSON.stringify({ type: "start", start: { id: "p2", url: "https://api.anthropic.com/v1/messages", method: "POST", ts: Date.now() / 1000 } }) });
    expect(page.els["pulse"].innerHTML).toContain(">Working<");
    expect(page.els["pulse"].innerHTML).toContain('class="p-slot p-state p-flight"');
    expect(page.errors).toEqual([]);
  });

  test("live status uses the active request model and effort, including the first call", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    const start = { id: "p2", url: "https://api.openai.com/v1/responses", method: "POST", ts: 1005,
      model: "gpt-5.4", effort: { v: "xhigh", title: "requested reasoning effort" } };
    const check = () => {
      const bar = page.els.pulse.innerHTML;
      expect(bar).toMatch(/^<span class="p-slot p-state p-flight">.*?<span class="p-label">Working</);
      expect(bar).toMatch(/class="p-slot p-model"><span class="p-v">gpt-5.4<\/span> <span[^>]*>effort xhigh</);
      expect(bar).not.toContain("claude-opus");
    };
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [], starts: [start] }) });
    check();
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")], starts: [start] }) });
    check();
    ws.onmessage!({ data: JSON.stringify({ type: "start-end", id: "p2" }) });
    expect(page.els.pulse.innerHTML).toContain(">Idle<");
    expect(page.errors).toEqual([]);
  });

  test("the cache window drains as a bar with the time left", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    const cached = msgPair("p1", { resBody: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900 } } });
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [cached] }) });
    const bar = page.els["pulse"].innerHTML;
    expect(bar).toContain('class="p-bar"');
    // the fixture's timestamps are 1970-epoch, so the window is long gone
    expect(bar).toContain("p-exp");
    expect(bar).toContain("expired");
    expect(page.errors).toEqual([]);
  });

  // The page used to be blank until the whole init frame landed. The
  // loading shell is MARKUP that ships before the data script, so the frame
  // paints first and the wait states a number.
  test("the loading shell ships before the data and boot takes it down", () => {
    const html = getLiveHtml({});
    const shellAt = html.indexOf('id="boot"');
    expect(shellAt).toBeGreaterThan(-1);
    expect(shellAt).toBeLessThan(html.indexOf("<!--CCTRACE_DATA-->"));
    expect(html).toContain('class="boot-row"');
    expect(html).toContain(".booted #boot { display: none; }");
    // a snapshot's payload lands after the shell, not in <head>
    const snap = renderSnapshot([msgPair("p1")]);
    expect(snap.indexOf('id="boot"')).toBeLessThan(snap.indexOf("window.__PAIRS__"));
  });

  test("a live page names what is coming, then clears the shell on init", () => {
    const page = bootPage(getLiveHtml({}));
    expect(page.body.classList.contains("booted")).toBe(false);
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "loading", pairs: 480, bytes: 71 * 1024 * 1024 }) });
    expect(page.els["boot-n"].textContent).toBe("Receiving 480 requests, 71.0MB");
    expect(page.body.classList.contains("booted")).toBe(false);
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    expect(page.body.classList.contains("booted")).toBe(true);
    expect(page.errors).toEqual([]);
  });

  test("a continuity merge says so quietly instead of moving the ground", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    ws.onmessage!({ data: JSON.stringify({ type: "history", pairs: [msgPair("p2"), msgPair("p3")] }) });
    expect(page.els["notice"].textContent).toBe("Added 2 earlier requests from previous runs of this session");
    expect(page.els["notice"].hidden).toBe(false);
    expect(page.errors).toEqual([]);
  });

  test("loading and live status have no invented activity; view pages hide the footer", () => {
    const html = getLiveHtml({});
    expect(html).toContain('id="boot-n">Loading trace');
    expect(html).not.toContain("Reticulating");
    expect(html).not.toContain("rotateBootVerb");
    expect(html).not.toContain("mid-loop");
    const view = bootPage(getLiveHtml({ mode: "view" }));
    const ws = view.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")] }) });
    expect(view.els["pulse"] === undefined || !view.els["pulse"].innerHTML).toBe(true);
  });

  test("the newest model call's cache chip states 'expired' when past its deadline", () => {
    // msgPair timestamps are 1970-epoch — any real now is past the 5m hold,
    // which is exactly the reopened-idle-session case the marker exists for.
    const cached = msgPair("p2", { resBody: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 900 } } });
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), cached]));
    page.goto("#/p/p2");
    expect(page.els["detail"].innerHTML).toContain("expired");
    page.goto("#/p/p1"); // NOT the newest — older deadlines mean nothing
    expect(page.els["detail"].innerHTML).not.toContain("· expired");
  });

  test("a single-pair deep link (@id) still works after the range grammar", () => {
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1"), msgPair("p2")] }) });
    page.goto("#/session/aaaabbbb/@p1");
    expect(page.errors).toEqual([]);
    expect(page.els["rp-slice"].style.display).not.toBe("block");
  });
});

describe("steps tree (turn → steps → final/recap)", () => {
  // One agentic loop on the wire: user ask, two tool steps (the first one's
  // result is_error), then the final response from the pair's response body.
  const loopPair = msgPair("p1", {
    reqBody: {
      messages: [
        { role: "user", content: "please fix the bug" },
        { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t1", input: { command: "bun test" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "1 fail" }] },
        { role: "assistant", content: [{ type: "tool_use", name: "Edit", id: "t2", input: { file_path: "src/x.ts", old_string: "a", new_string: "b" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] },
      ],
    },
    resBody: { content: [{ type: "text", text: "fixed it" }], stop_reason: "end_turn" },
  });

  function threadsHtml(pairs: TracePair[]) {
    const page = bootSnapshotPage(renderSnapshot(pairs));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
    return frag!.html;
  }

  test("every step carries its address, and the hover says which step of how many", () => {
    const html = threadsHtml([loopPair]);
    expect(html).toContain('<span class="oa">1</span><span class="ot">please fix the bug</span>');
    expect(html).toContain('<span class="oa">1.1</span>');
    expect(html).toContain('<span class="oa">1.2</span>');
    expect(html).toContain('<span class="oa">1.3</span><span class="ot">fixed it</span>');
    // the tip names the step by its address and what it cost
    expect(html).toContain('data-tip="1.1, unattributed"');
    expect(html).toContain('data-tip="1.2, unattributed"');
    expect(html).toMatch(/data-tip="1\.3\t≈\$/);
    // the address is the link, in the same format the page prints
    expect(html).toMatch(/href="#\/session\/[^"]+\/~1\.2"/);
  });

  test("a step whose tool call errored says so, in a word", () => {
    const html = threadsHtml([loopPair]);
    expect(html).toContain('<span class="os err">error</span>');
  });

  test("the final row names its wire stop reason", () => {
    const html = threadsHtml([loopPair]);
    expect(html).toContain('class="orow orow-final"');
    // an ordinary end is not news; the hover says how a reply stopped only
    // when it stopped some other way
    expect(html).not.toContain("end_turn");
  });

  test("a continuation summary heads its turn as a recap, never as the human's ask", () => {
    const cont = msgPair("p2", {
      reqBody: {
        messages: [
          { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary covers..." },
        ],
      },
      resBody: { content: [{ type: "text", text: "resuming" }], stop_reason: "end_turn" },
    });
    const html = threadsHtml([cont]);
    expect(html).toContain('<span class="sys-tag">recap</span>');
    expect(html).toContain("written by: the harness");
    expect(html).toContain('class="orow orow-ask orow-harness"');
    // and in the conversation it never gets the ask's ground
    const page = bootSnapshotPage(renderSnapshot([cont]));
    page.goto("#/session");
    expect(page.els["convo"].innerHTML).toContain("Continuation summary");
    expect(page.els["convo"].innerHTML).not.toContain('<div class="ask">');
  });

  test("a genuine ask is never tagged as harness, and healthy steps report no state", () => {
    const html = threadsHtml([loopPair]);
    expect(html).toContain('class="orow orow-ask"');
    expect(html).not.toContain("orow-harness");
    expect(html).not.toContain("sys-tag");
    // the healthy Edit step has no state word of its own
    const at = html.indexOf('<span class="oa">1.2</span>');
    const editRow = html.slice(at, html.indexOf("</a>", at));
    expect(editRow).toContain("Edit");
    expect(editRow).not.toContain('class="os');
  });
});

describe("sessions sidebar: ordering + subagent nesting", () => {
  const SID_B = JSON.stringify({ session_id: "bbbb2222-cccc-dddd-eeee-ffff00002222" });
  const agentPrompt = "explore the repo layout and report the entry points";

  // Session A: a main chat that dispatches a Task, plus the subagent run it
  // spawned. Session B: an unrelated, newer session.
  const dispatchPair = msgPair("p2", {
    reqBody: {
      messages: [
        { role: "user", content: "please fix the bug" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_task", name: "Task", input: { subagent_type: "Explore", description: "explore repo", prompt: agentPrompt } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_task", content: "found them" }] },
      ],
    },
    resBody: { content: [{ type: "text", text: "fixed" }], stop_reason: "end_turn" },
  });
  const subagentPair = msgPair("p3", {
    reqBody: { messages: [{ role: "user", content: agentPrompt }] },
  });
  const otherSessionPair = msgPair("p9", {
    reqBody: {
      metadata: { user_id: SID_B },
      messages: [{ role: "user", content: "unrelated newer session" }],
    },
  });
  const PAIRS = [dispatchPair, subagentPair, otherSessionPair];

  function sidebar(pairs: TracePair[]) {
    const page = bootSnapshotPage(renderSnapshot(pairs));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
    return { page, html: frag!.html };
  }

  test("a subagent hangs off the step that dispatched it", () => {
    const { page } = sidebar(PAIRS);
    page.goto("#/session/aaaabbbb");
    const html = page.els["threads"].innerHTML as string;
    const agents = [...html.matchAll(/class="orow orow-agent"/g)].map((m) => m.index!);
    expect(agents).toHaveLength(1); // one row, not one there and one in a list
    // right after the spawning step (1.1), before the answer it led to (1.2)
    expect(html.indexOf('<span class="oa">1.1</span>')).toBeLessThan(agents[0]!);
    expect(agents[0]!).toBeLessThan(html.indexOf('<span class="oa">1.2</span>'));
    expect(page.errors).toEqual([]);
  });

  test("nested subagents remain reachable in both the outline and the thread picker", () => {
    const nestedPrompt = "check the mobile navigation";
    const child = msgPair("p4", {
      reqBody: { messages: [
        { role: "user", content: agentPrompt },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_nested", name: "Task", input: { subagent_type: "Explore", description: "mobile layout", prompt: nestedPrompt } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_nested", content: "checked" }] },
      ] },
    });
    const grandchild = msgPair("p5", { reqBody: { messages: [{ role: "user", content: nestedPrompt }] } });
    const { page, html } = sidebar([dispatchPair, child, grandchild]);
    // child under its spawning step, grandchild under the child
    const rows = [...html.matchAll(/class="orow orow-agent"[^>]*>.*?<span class="ot">([^<]*)</gs)].map((m) => m[1]);
    expect(rows).toEqual(["[Explore] explore repo", "[Explore] mobile layout"]);
    expect(html).toContain("mobile layout");
    const picker = page.els["thread-jump"];
    expect((picker.innerHTML.match(/<option /g) || []).length).toBe(3);
    expect(picker.innerHTML).toContain("&gt; &gt; [Explore] mobile layout");
    const key = [...picker.innerHTML.matchAll(/value="([^"]+)"/g)][2]![1]!;
    page.goto("#/session/" + encodeURIComponent(key));
    expect(page.els["thread-parent"].hidden).toBe(false);
    expect(page.els["thread-parent"].dataset.tuid).toBe("tu_nested");
    expect(page.els["convo"].innerHTML).toContain(nestedPrompt);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("focus mode preserves the independent outline preference and Escape stays in the session", () => {
    const { page } = sidebar(PAIRS);
    page.els["threads-toggle"].onclick!({});
    expect(page.body.classList.contains("threads-collapsed")).toBe(true);
    page.els["focus-toggle"].onclick!({});
    expect(page.body.classList.contains("present")).toBe(true);
    page.fireKey("Escape");
    expect(page.body.classList.contains("present")).toBe(false);
    expect(page.body.classList.contains("threads-collapsed")).toBe(true);
    expect(page.body.classList.contains("view-session")).toBe(true);
    page.els["focus-toggle"].onclick!({});
    page.goto("#/context");
    expect(page.body.classList.contains("present")).toBe(false);
    expect(page.errors).toEqual([]);
  });

  test("the thread picker follows the actual selection when returning to the main route", () => {
    const { page } = sidebar(PAIRS);
    const picker = page.els["thread-jump"];
    const keys = [...picker.innerHTML.matchAll(/value="([^"]+)"/g)].map(m => m[1]!);
    const initial = picker.value;
    const other = keys.find(k => k !== initial)!;
    page.goto("#/session/" + encodeURIComponent(other));
    expect(picker.value).toBe(other);
    page.goto("#/session");
    expect(picker.value).toBe(initial);
    expect(page.errors).toEqual([]);
  });

  test("sessions order newest activity first, deterministically", () => {
    const { html } = sidebar(PAIRS);
    const bAt = html.indexOf('data-sid="bbbb2222');
    const aAt = html.indexOf('data-sid="aaaabbbb');
    expect(bAt).toBeGreaterThan(-1);
    expect(aAt).toBeGreaterThan(bAt); // p9 (t=1009) is newer than session A's pairs
  });

  test("the subagent stays reachable whichever thread is selected", () => {
    const page = bootSnapshotPage(renderSnapshot(PAIRS));
    page.goto("#/session");
    const keys = [...page.els["thread-jump"].innerHTML.matchAll(/value="([^"]+)"/g)].map((m) => m[1]!);
    expect(keys).toHaveLength(3);
    for (const k of keys) {
      page.goto("#/session/" + encodeURIComponent(k));
      const frag = page.fragments.filter((f) => f.id === "threads").pop();
      expect((frag!.html.match(/\[Explore\] explore repo<\/span>/g) || []).length).toBe(1);
    }
    expect(page.errors).toEqual([]);
  });

  test("a subagent's convo pane carries the jump back to the parent's spawn turn", () => {
    const page = bootSnapshotPage(renderSnapshot(PAIRS));
    page.goto("#/session");
    const keys = [...page.els["thread-jump"].innerHTML.matchAll(/value="([^"]+)"/g)].map((m) => encodeURIComponent(m[1]!));
    let note = "";
    for (const k of keys) {
      page.goto("#/session/" + k);
      const convo = page.els["convo"].innerHTML;
      if (convo.includes("agent-note")) note = convo;
    }
    expect(note).toContain("jumpToParent(event, this)");
    expect(note).toContain('data-tuid="tu_task"');
    expect(note).toContain("dispatched by <a ");
    expect(page.errors).toEqual([]);
  });
});

// A long text reads IN PLACE: bounded height, its own scroll, its size
// stated, one expand in the corner. The clamp + "show all · N chars" made
// every long tool result a two-step read.
describe("long texts read in place", () => {
  const long = "line of output\n".repeat(400);
  const p = msgPair("p1", {
    reqBody: {
      messages: [
        { role: "user", content: "run it" },
        { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t1", input: { command: "bun test" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: long }] },
      ],
    },
    resBody: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
  });

  test("a long block is a scroll box with its size in the header, not a clamp", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain('class="msg-box"');
    expect(convo).toContain('class="msg-box-s"');
    expect(convo).toContain("6.0k chars · 401 lines");
    expect(convo).toContain('onclick="toggleBox(this)"');
    expect(convo).not.toContain("msg-clamp");
    expect(convo).not.toContain("show all");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("the detail panel uses the same box", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/p/p1");
    expect(page.els["detail"].innerHTML).toContain('class="msg-box"');
    expect(page.errors).toEqual([]);
  });
});

// Peek on hover, expand on click. An inline auto-expand shifts the layout
// out from under the cursor; a fixed popover anchored to the row does not.
describe("reasoning the provider sealed", () => {
  const convoOf = (content: any[]) => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1", {
      reqBody: { messages: [{ role: "user", content: "run it" }] },
      resBody: { content, stop_reason: "end_turn" },
    })]));
    page.goto("#/session");
    expect(page.errors).toEqual([]);
    return page.els["convo"].innerHTML as string;
  };
  const sealed = { type: "redacted_thinking", data: "x" };

  test("takes no line beside words or work, and is said when there is nothing else", () => {
    expect(convoOf([sealed, { type: "text", text: "All done." }])).not.toContain("redacted thinking");
    expect(convoOf([{ type: "thinking", thinking: "(encrypted reasoning)" }, { type: "text", text: "All done." }])).not.toContain("encrypted reasoning");
    expect(convoOf([sealed])).toContain("redacted thinking");
  });

  test("readable thinking keeps its line", () => {
    expect(convoOf([{ type: "thinking", thinking: "weigh the options" }, { type: "text", text: "All done." }])).toContain("weigh the options");
  });
});

describe("the peek on a collapsed tool row", () => {
  test("conversation tool folds are peekable and drop the duplicate hint tip", () => {
    const p = msgPair("p1", {
      reqBody: {
        messages: [
          { role: "user", content: "run it" },
          { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t1", input: { command: "x".repeat(120) } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }] },
        ],
      },
      resBody: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain("<summary data-peek>");
    // the peek says everything the hint tip said, so the tip is not emitted
    expect(convo).not.toMatch(/<summary data-peek data-tip=/);
    expect(page.errors).toEqual([]);
  });

  test("the page ships the peek panel and its 250ms dwell", () => {
    const html = getLiveHtml({});
    expect(html).toContain("PEEK_DELAY = 250");
    expect(html).toContain('pk.className = \'peek\'');
    expect(html).toContain(".peek.show { display: block; }");
  });

  test("tooltips lay key: value lines out as a grid, at a 400ms dwell", () => {
    const html = getLiveHtml({});
    expect(html).toContain("SHOW_DELAY = 400");
    expect(html).toContain('class="tip-rows"');
    expect(html).toContain(".tip-rows {");
    expect(html).toContain("max-width: 340px");
  });

  test("tips that restated visible text are gone", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    const rows = page.fragments.filter((f) => f.id === "pairs").map((f) => f.html).join("\n");
    // the status chip already reads "200"; the category badge already reads its label
    expect(rows).not.toContain('title="HTTP 200"');
    expect(rows).not.toContain('title="Messages"');
    expect(getLiveHtml({})).not.toContain('id="tab-requests" title="Requests"');
  });
});

// A Read/Write/Edit under ~/.claude/projects/<key>/memory/ is the agent
// remembering, and every surface that names a tool says so.
// The rail is [gutter][node][label]: the context gutter LEADS every row
// the way the pen leads a request row, subagents branch off into their own
// indented sub-column, and a failed step breaks the spine.
describe("the session rail's spine", () => {
  const u = (s: string) => ({ role: "user", content: s });
  const a = (s: string) => ({ role: "assistant", content: [{ type: "text", text: s }] });

  test("a row is an address, words, and a state: no gutter of measurements", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    page.goto("#/session");
    const rail = page.els["threads"].innerHTML;
    for (const row of rail.split("<a class=\"orow").slice(1)) {
      expect(row).toMatch(/^[^>]*><span class="oa">.*?<\/span><span class="ot">/s);
    }
    expect(rail).not.toContain("tctx");
    // what the gutter measured is one hover away, with its denominator
    expect(rail).toMatch(/prompt: 100\tuncached\n(?:.*\n)*?window: 0%\tof [\d.]+m/);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a fan-out of subagents branches into an indented sub-column, capped with a count", () => {
    const spawn = (i: number) => ({ type: "tool_use", id: "tu" + i, name: "Task", input: { subagent_type: "Explore", description: "probe " + i, prompt: "explore area " + i } });
    const parent = msgPair("p1", {
      reqBody: { messages: [
        u("fan out"),
        { role: "assistant", content: [spawn(1), spawn(2), spawn(3), spawn(4), spawn(5)] },
        { role: "user", content: [1, 2, 3, 4, 5].map((i) => ({ type: "tool_result", tool_use_id: "tu" + i, content: "done" })) },
      ] },
      resBody: { content: [{ type: "text", text: "all back" }], stop_reason: "end_turn" },
    });
    const kids = [1, 2, 3, 4, 5].map((i) => msgPair("k" + i, { reqBody: { messages: [u("explore area " + i)] } }));
    const page = bootSnapshotPage(renderSnapshot([parent, ...kids]));
    page.goto("#/session");
    const rail = page.els["threads"].innerHTML;
    // three under the step that ordered them, the rest behind a count
    const step = rail.slice(rail.indexOf('<span class="oa">1.1</span>'), rail.indexOf('<span class="oa">1.2</span>'));
    expect((step.match(/class="orow orow-agent"/g) || []).length).toBe(3);
    expect(step).toContain("2 more subagents</span></button>");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a failed run breaks the spine, dashed and red", () => {
    const hist = [u("q one"), a("r1"), u("q two")];
    const ok1 = msgPair("p1");
    const fail = msgPair("p2", { reqBody: { messages: hist }, resBody: undefined as any });
    (fail.response as any).status = 500;
    const ok2 = msgPair("p3", { reqBody: { messages: hist }, resBody: { content: [{ type: "text", text: "r2" }] } });
    const page = bootSnapshotPage(renderSnapshot([ok1, fail, ok2]));
    page.goto("#/session");
    expect(page.els["threads"].innerHTML).toMatch(/class="orow orow-err" href="#\/p\/p2"[^>]*>.*?Failed request · 500/s);
    // red is a word, not a drawing
    expect(getLiveHtml({})).toContain(".orow-err .ot { color: var(--red); }");
    expect(page.errors).toEqual([]);
  });

  test("the outline lights the turn under the reading position", () => {
    const html = getLiveHtml({});
    expect(html).toContain("function syncOutlineCur()");
    expect(html).toContain(".orow.cur, .orow.picked {");
  });
});

// Session facts stay in the heading while the conversation scrolls.
describe("the session chips stay put", () => {
  test("the chips belong to the fixed session heading", () => {
    const html = getLiveHtml({});
    const shell = parseFragment(html);
    const find = (node: any, id: string): any => {
      if (node.attrs?.some((a: any) => a.name === "id" && a.value === id)) return node;
      for (const child of node.childNodes || []) {
        const found = find(child, id);
        if (found) return found;
      }
    };
    const chips = find(shell, "session-chips");
    expect(chips.parentNode).toBe(find(shell, "session-heading"));
  });

  test("the thread's facts are one line: model and effort first, errors last", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1", {
      reqBody: { output_config: { effort: "high" } },
    })]));
    page.goto("#/session");
    const facts = page.els["session-chips"].innerHTML;
    expect(facts).toMatch(/^<span class="fact fact-model"[^>]*>opus-4-6 <span class="model-effort">effort high<\/span><\/span>/);
    expect(facts).toContain("effort: high");
    expect(facts).toContain(">1 request</span>");
    // a clean thread reports no errors rather than a zero
    expect(facts).not.toContain("err");
    // the conversation carries no chip row of its own
    expect(page.els.convo.innerHTML).not.toContain('class="kvs"');
    expect(page.els.convo.innerHTML).toContain('>effort high</span>');
    expect(page.els.threads.innerHTML).toContain("model: opus-4-6\thigh");
    page.goto("#/p/p1");
    expect(page.els.detail.innerHTML).toMatch(/<b>model<\/b><span class="model">claude-opus-4-6<\/span><\/span><span class="kv"[^>]*><b>effort<\/b><span>high<\/span><\/span><span class="kv"[^>]*><b>stream/);
    // from a request, its context is one click away
    expect(page.els.detail.innerHTML).toMatch(/<a href="#\/context\/[^"]+">Open its context<\/a>/);
    expect(page.errors).toEqual([]);
  });
});

// A screenshot the agent looked at is evidence, not an attachment to
// unfold. Shown by default, bounded, a run of them is a grid, click opens
// the lightbox.
describe("images are shown, bounded, galleried", () => {
  const png = (n: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo" + n } });
  const p = msgPair("p1", {
    reqBody: {
      messages: [
        { role: "user", content: [{ type: "text", text: "look" }, png("A")] },
        { role: "assistant", content: [{ type: "tool_use", name: "Read", id: "t1", input: { file_path: "/shots/a.png" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [png("B"), png("C"), png("D")] }] },
      ],
    },
    resBody: { content: [{ type: "text", text: "seen" }], stop_reason: "end_turn" },
  });

  test("a single image renders shown and lazy; a run of them becomes a gallery", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain('class="msg-img" loading="lazy"');
    expect(convo).toContain('class="msg-imgwrap gal"');
    // three images in the Read result, one wrapper around them
    expect((convo.match(/class="msg-img"/g) || []).length).toBe(4);
    expect((convo.match(/class="msg-imgwrap gal"/g) || []).length).toBe(1);
    expect(convo).not.toContain("classList.toggle('full')");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("the page ships the lightbox and bounds decoded bitmaps", () => {
    const html = getLiveHtml({});
    expect(html).toContain("content-visibility: auto");
    expect(html).toContain(".lbx.show { display: flex; }");
    expect(html).toContain(".msg-img { display: block; max-width: 100%; max-height: 360px;");
  });

  test("a remote image is still named, never fetched", () => {
    const remote = msgPair("p2", {
      reqBody: { messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/x.png" } }] }] },
    });
    const page = bootSnapshotPage(renderSnapshot([remote]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain("not fetched");
    expect(convo).not.toContain('src="https://evil.example');
    expect(page.errors).toEqual([]);
  });
});

describe("memory operations get a mark", () => {
  const MEM = "/home/deva/.claude/projects/-Users-eric-cctrace/memory/cctrace-cost-view.md";
  const p = msgPair("p1", {
    reqBody: {
      messages: [
        { role: "user", content: "remember that" },
        { role: "assistant", content: [{ type: "tool_use", name: "Write", id: "t1", input: { file_path: MEM, content: "notes" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "written" }] },
      ],
    },
    resBody: { content: [{ type: "text", text: "remembered" }], stop_reason: "end_turn" },
  });

  test("the conversation fold names the store, the verb and the note", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain("fold-mem");
    expect(convo).toContain("Memory · write · cctrace-cost-view.md");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("the rail names it too, in the memory ink", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    expect(page.els["threads"].innerHTML).toContain('tname tname-mem">Memory</span> write · cctrace-cost-view.md');
    expect(page.errors).toEqual([]);
  });

  test("the record stream carries the same label and mark", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/context/=stream");
    const deck = page.els["context-view"].innerHTML;
    expect(deck).toContain("tj-mem");
    expect(deck).toContain("Memory · write · cctrace-cost-view.md");
    expect(page.errors).toEqual([]);
  });

  test("a plain file edit keeps the plain fold", () => {
    const plain = msgPair("p2", {
      reqBody: { messages: [
        { role: "user", content: "edit it" },
        { role: "assistant", content: [{ type: "tool_use", name: "Write", id: "t2", input: { file_path: "/repo/src/ui.ts", content: "x" } }] },
      ] },
    });
    const page = bootSnapshotPage(renderSnapshot([plain]));
    page.goto("#/session");
    expect(page.els["convo"].innerHTML).not.toContain("fold-mem");
    expect(page.errors).toEqual([]);
  });
});

describe("rich tool bodies in the session view", () => {
  test("an Edit fold carries the diff, hostile content stays escaped, raw input one fold deeper", () => {
    const p = msgPair("p1", {
      reqBody: {
        messages: [
          { role: "user", content: "fix it" },
          { role: "assistant", content: [{ type: "tool_use", name: "Edit", id: "t1", input: { file_path: "src/x.ts", old_string: "if (a < b) {", new_string: "if (a <= b) { // <script>" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        ],
      },
      resBody: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain('class="diffview"');
    expect(convo).toContain("- if (a &lt; b) {");
    expect(convo).toContain("+ if (a &lt;= b) { // &lt;script&gt;");
    expect(convo).toContain("raw input");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("mask ships category CSS with sid excluded by default", () => {
    const html = getLiveHtml({});
    expect(html).toContain('data-mask="sid"');
    expect(html).toContain("mask-title [data-mask=");
    expect(html).toContain("return ['title', 'usage'];");
  });

  test("the overflow menu downloads and rewrites nothing, and a snapshot has no server to ask", () => {
    const live = bootPage(getLiveHtml({}));
    const ws = live.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [msgPair("p1")], traceBytes: 5 * 1024 * 1024 }) });
    // the trace-size metric rides the ws frames into the totals' breakdown
    expect(live.els["stats"].dataset.tip).toContain("trace: 5.0MB");
    live.els["actions-toggle"].onclick!({ stopPropagation() {} } as any);
    const menu = live.els["act-run"].innerHTML;
    expect(menu).not.toMatch(/purge|compact/i);
    expect(menu).toContain('href="/api/snapshot.html"');
    expect(menu).toContain('href="/api/session.md?sid=');
    expect(menu).not.toContain("click copies");
    // theme, mask and keyboard are the page's own: a snapshot keeps the menu
    // and loses only what needs a server
    const snap = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    snap.els["actions-toggle"].onclick!({ stopPropagation() {} } as any);
    expect(snap.els["act-run"].innerHTML).toBe("");
    expect(snap.els["theme-toggle"].innerHTML).toContain("Theme");
    expect(snap.errors).toEqual([]);
  });
});

describe("generated markup grammar", () => {
  test("hostile captures render on every route with zero HTML parse errors", () => {
    const page = bootSnapshotPage(renderSnapshot(HOSTILE));
    allRoutes(page, HOSTILE);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a sub-$0.0001 cost renders as text, not as a tag", () => {
    const page = bootSnapshotPage(renderSnapshot([HOSTILE[0]]));
    page.goto("#/p/p1");
    expect(page.els["detail"].innerHTML).toContain("&lt;$0.0001");
  });

  test("ANSI escapes are stripped from rendered conversation text", () => {
    const page = bootSnapshotPage(renderSnapshot([HOSTILE[1]]));
    page.goto("#/p/p2");
    const html = page.els["detail"].innerHTML;
    expect(html).toContain("stdout: Bold and bell");
    expect(html).not.toContain("");
    expect(html).not.toContain("[1m");
    expect(html).not.toContain("");
  });
});

// One bar answers "what am I looking at" and "where am I". If the active tab
// or the title stops following the route, or the identity stops naming the
// run, the page stops answering the only questions chrome exists for.
describe("the bar", () => {
  test("an empty hash lands on the conversation; the active tab and the title follow the route", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    expect(page.els["page-title"].textContent).toBe("Session");
    expect(page.els["tab-session"].classList.contains("active")).toBe(true);
    expect(page.els["convo"].innerHTML).toContain('<div class="ask">');
    page.goto("#/requests");
    expect(page.els["page-title"].textContent).toBe("Requests");
    expect(page.els["tab-requests"].classList.contains("active")).toBe(true);
    expect(page.els["tab-session"].classList.contains("active")).toBe(false);
    page.goto("#/session");
    expect(page.els["page-title"].textContent).toBe("Session");
    page.goto("#/context");
    expect(page.els["page-title"].textContent).toBe("Context");
    expect(page.errors).toEqual([]);
  });

  test("a trace without a conversation lands on the request list", () => {
    const quota = msgPair("p1", { reqBody: { max_tokens: 1, messages: [{ role: "user", content: "quota" }] } });
    const page = bootSnapshotPage(renderSnapshot([quota]));
    expect(page.els["page-title"].textContent).toBe("Requests");
    expect(page.fragments.some((f) => f.id === "pairs" && f.html.includes("quota probe"))).toBe(true);
    expect(page.errors).toEqual([]);
  });

  test("one selection: a step picked in Requests is the step Session, Context and the evidence show", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), loopPairWithTool()]));
    page.goto("#/p/p7");
    expect(page.els["detail"].innerHTML).toContain('class="d-addr mono">1.2<');
    page.goto("#/session/aaaabbbb");
    expect(page.els["convo"].innerHTML).toMatch(/class="turn turn-assistant[^"]* picked"[^>]*data-pair="p7"/);
    expect(page.els["threads"].innerHTML).toMatch(/class="orow orow-final picked"[^>]*data-pair="p7"/);
    page.goto("#/context/aaaabbbb");
    expect(page.els["context-view"].innerHTML).toMatch(/class="cx-colw[^"]* pinned"[^>]*data-cxbar="p7"/);
    // and an address in the URL selects the step it names
    const fresh = bootSnapshotPage(renderSnapshot([msgPair("p1"), loopPairWithTool()]));
    fresh.goto("#/session/aaaabbbb/~1.2");
    fresh.goto("#/context/aaaabbbb");
    expect(fresh.els["context-view"].innerHTML).toMatch(/class="cx-colw[^"]* pinned"[^>]*data-cxbar="p7"/);
    expect(fresh.errors).toEqual([]);
  });

  // The identity is a place and a subject, not a path and two hashes.
  test("the bar reads project / subject, with the client as a mark", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1", {
      reqBody: { messages: [{ role: "user", content: "fold the harness notes to one line" }] },
    })], { project: "cctrace", projectPath: "/repo/cctrace", client: "claude", traceFile: "trace-x.jsonl", traceRelPath: "/store/trace-x.jsonl" }));
    const who = page.els["ctx"].innerHTML;
    // the client is a glyph with a name, never the bare wire word
    expect(who).toContain('<span class="runid-mark" title="Claude">');
    expect(who).not.toContain(">claude<");
    expect(who).toContain('>cctrace</span><span class="runid-sep">/</span>');
    // no generated title: the human's own first prompt stands in
    expect(who).toMatch(/class="runid-title"[^>]*>fold the harness notes to one line</);
    expect(who).not.toContain("aaaabbbb"); // a hash is not a subject
    // the ids and the clock are one click away, each copyable in full
    page.els["who-btn"].onclick!({ stopPropagation() {} } as any);
    const facts = page.els["who-facts"].innerHTML;
    expect(facts).toContain('data-copy="aaaabbbb-cccc-dddd-eeee-ffff00001111"');
    expect(facts).toContain('data-copy="/repo/cctrace"');
    expect(facts).toContain("trace-x.jsonl");
    expect(facts).toMatch(/Started<\/span><span class="mi-r mono">\d{4}-\d{2}-\d{2} /);
    expect(page.errors).toEqual([]);
  });

  test("a generated session title wins the name line, and the tab title agrees", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")], {
      project: "cctrace", client: "codex", sessionTitle: "the fold takes bytes, not the reading",
    }));
    expect(page.els["ctx"].innerHTML).toContain("the fold takes bytes, not the reading");
    expect(String(page.doc.title)).toContain("the fold takes bytes, not the reading");
    expect(String(page.doc.title)).toContain("Codex");
    expect(page.errors).toEqual([]);
  });

  test("the bar is one row: no rail, no counts on tabs, and the same four tabs on every page", () => {
    const html = getLiveHtml({});
    const bar = html.slice(html.indexOf('<header id="bar">'), html.indexOf("</header>"));
    const tabs = [...bar.matchAll(/id="tab-[a-z]+"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(tabs).toEqual(["Session", "Context", "Requests", "Runs"]);
    expect(html).not.toContain('id="nav"');
    const dash = getDashboardHtml({});
    const dashBar = dash.slice(dash.indexOf('<header id="bar">'), dash.indexOf("</header>"));
    const dashTabs = [...dashBar.matchAll(/class="tab[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(dashTabs.slice(0, 4)).toEqual(["Session", "Context", "Requests", "Runs"]);
    // both pages read the same frame stylesheet
    const token = "--rack:";
    expect(html).toContain(token);
    expect(dash).toContain(token);
  });
});

// The row is a recording before it is a record: the pen states duration on
// a shared scale, and a wait the list would otherwise close silently gets
// its own band. An hour of nothing must never read as the next line.
describe("the recorded request row", () => {
  function rowsHtml(page: ReturnType<typeof bootSnapshotPage>): string {
    const from = page.fragments.length;
    page.goto("#/requests");
    return page.fragments.slice(from).filter((f) => f.id === "pairs").map((f) => f.html).join("\n");
  }

  test("a row lines up under the header: address, words, numbers, the pen beside its time", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    const html = rowsHtml(page);
    const cols = (s: string) => [...s.matchAll(/<span class="(rq-[a-z]+(?: rq-[a-z]+)?)/g)].map((m) => m[1]!.split(" ").pop());
    const head = cols(html.slice(html.indexOf('class="rq rq-head"'), html.indexOf("</div>", html.indexOf('class="rq rq-head"'))));
    const row = html.slice(html.indexOf('<a class="rq" href="#/p/p1">'));
    for (const c of ["rq-model", "rq-in", "rq-out", "rq-cache", "rq-cost", "rq-ttft", "rq-dur", "rq-at"]) {
      expect(head).toContain(c);
      expect(cols(row)).toContain(c);
    }
    expect(row).toContain('<span class="rq-addr">1.1</span>');
    expect(row).toContain('<span class="rq-s">hello</span>');
    expect(html).toContain('class="pen"');
    expect(html).toContain("30s wide"); // the scale is stated once, in the header
    // grouped under the ask it served, which links to it
    expect(html).toMatch(/<a href="#\/session\/[^"]+\/~1"[^>]*><span class="rq-addr"><b>1<\/b><\/span><span class="rq-ask">hi</);
  });

  test("two conversations that ran at once are never filed under each other", () => {
    const SID_B = JSON.stringify({ session_id: "bbbb2222-cccc-dddd-eeee-ffff00002222" });
    const other = msgPair("p2", { reqBody: { metadata: { user_id: SID_B }, messages: [{ role: "user", content: "the other one" }] } });
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), other, loopPairWithTool()])); // p7 continues p1's thread
    const html = rowsHtml(page);
    const order = [...html.matchAll(/class="rq-ask">([^<]+)<|href="#\/p\/(p\d)"/g)].map((m) => m[1] || m[2]);
    expect(order).toEqual(["hi", "p1", "the other one", "p2", "hi", "p7"]);
  });

  test("background traffic starts hidden behind a counted control, and the choice persists", () => {
    const tele = (id: string) => ({
      id,
      request: { timestamp: 1000, method: "POST", url: "https://api.anthropic.com/api/event_logging/batch", headers: {}, body: {} },
      response: { timestamp: 1001, status: 200, headers: {}, body: {} },
      duration: 10, loggedAt: "x",
    }) as unknown as TracePair;
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), tele("t2"), tele("t3")]));
    page.goto("#/requests");
    expect(page.els["bg-toggle"].hidden).toBe(false);
    expect(page.els["bg-toggle"].innerHTML.replace(/<[^>]+>/g, "")).toContain("2 background hidden show");
    expect(rowsHtml(page)).not.toContain("event_logging");
    const before = page.fragments.length;
    page.els["bg-toggle"].onclick!({} as any);
    expect(page.fragments.slice(before).some((f) => f.id === "pairs" && f.html.includes("event_logging"))).toBe(true);
    expect(page.els["bg-toggle"].innerHTML.replace(/<[^>]+>/g, "")).toContain("2 background shown hide");
    expect(getLiveHtml({})).toContain("localStorage.setItem('cctrace-background'");
    // a text filter searches everything: a hidden row is never a missing one
    page.els["bg-toggle"].onclick!({} as any);
    page.els["filter"].value = "event_logging";
    page.els["filter"].oninput?.({ target: page.els["filter"] } as any);
    expect(page.errors).toEqual([]);
    // nothing to hide: no control
    expect(bootSnapshotPage(renderSnapshot([msgPair("p1")])).els["bg-toggle"].hidden).toBe(true);
  });

  test("a quiet stretch over the fold threshold becomes a named band", () => {
    const a = msgPair("p1");
    const b = msgPair("p2");
    // b starts 25 minutes after a (timestamps are seconds on the wire)
    (b.request as unknown as { timestamp: number }).timestamp =
      (a.request as unknown as { timestamp: number }).timestamp + 25 * 60;
    const page = bootSnapshotPage(renderSnapshot([a, b]));
    expect(rowsHtml(page)).toContain("with nothing on the wire");
  });

  test("consecutive requests draw no band", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), msgPair("p2")]));
    expect(rowsHtml(page)).not.toContain("with nothing on the wire");
  });
});

describe("header trace totals", () => {
  test("the stats rollup sums requests, tokens, and est cost with a breakdown tip", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), msgPair("p2")]));
    const stats = page.els["stats"]!;
    expect(stats.innerHTML).toMatch(/^<span>\$[\d.]+<\/span><span>200 in<\/span><span>100 out<\/span>$/);
    expect(String(stats.dataset.tip)).toContain("requests: 2\t2 to a model");
  });

  // A budgeted page must SAY it is the newest slice — a silent 78% drop
  // once shipped on /view/<run-id> (2026-08-31).
  test("the truncation chip states the kept slice; absent meta renders nothing", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")], {
      truncated: { droppedLines: 343, droppedBytes: 400 * 1024 * 1024, keptBytes: 32 * 1024 * 1024 },
    }));
    const chip = String(page.els["trunc"].innerHTML);
    expect(chip).toContain("newest 32.0MB of 432.0MB");
    expect(chip).toContain("left out: 343 older");
    const clean = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    expect(String(clean.els["trunc"].innerHTML)).toBe("");
    expect(page.errors).toEqual([]);
  });
});

describe("broken pairs degrade to one visible card", () => {
  test("a request-less pair is dropped at ingestion; the rest of the page renders", () => {
    const broken = { id: "bad1", request: null, response: null, duration: 0 } as unknown as TracePair;
    const page = bootSnapshotPage(renderSnapshot([HOSTILE[0], broken]));
    allRoutes(page, [HOSTILE[0]]);
    expect(page.errors).toEqual([]);
    // the good pair still renders everywhere
    expect(page.els["convo"].innerHTML).toContain("hello");
  });

  test("loader drops torn lines and structurally broken pairs, with counts", () => {
    const good = JSON.stringify(msgPair("p9"));
    const text = [good, '{"id":"x","request":null}', '{"torn...', ""].join("\n");
    const stats: TraceParseStats = { torn: 0, invalid: 0 };
    const pairs = parseTraceText(text, stats);
    expect(pairs).toHaveLength(1);
    expect(stats).toEqual({ torn: 1, invalid: 1 });
  });
});

describe("verifySnapshot", () => {
  test("a healthy snapshot passes", () => {
    const html = renderSnapshot(HOSTILE);
    expect(verifySnapshot(html, HOSTILE.length)).toBeNull();
  });

  test("a wrong pair count is reported", () => {
    const html = renderSnapshot(HOSTILE);
    expect(verifySnapshot(html, 99)).toContain("expected 99");
  });

  test("a tampered payload is reported", () => {
    const html = renderSnapshot(HOSTILE).replace("__PAIRS__ = [", "__PAIRS__ = [oops");
    expect(verifySnapshot(html, HOSTILE.length)).toContain("not valid JSON");
  });
});

describe("sessions layer rendering", () => {
  const SID_B = JSON.stringify({ session_id: "bbbb2222-cccc-dddd-eeee-ffff00002222" });

  test("a trace with one session and one conversation is just its outline: no header row for either", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), msgPair("p2")]));
    page.goto("#/session");
    const threadsFrag = page.fragments.filter((f) => f.id === "threads").pop();
    expect(threadsFrag!.html).not.toContain("osess");
    expect(threadsFrag!.html).not.toContain("orow-thread");
    expect(threadsFrag!.html).toMatch(/^<a class="orow orow-ask"/); // the first ask is the first row
    // the thread picker has nothing to pick either
    expect(page.els["thread-jump"].hidden).toBe(true);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("two session ids render collapsible sections, newest first, grammar-clean", () => {
    const older = msgPair("p1");
    const newer = msgPair("p9", { reqBody: { metadata: { user_id: SID_B } } });
    (newer.request as any).timestamp = 99999;
    const page = bootSnapshotPage(renderSnapshot([older, newer]));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    // each named by what it opened with, the id beside it
    const heads = [...frag!.html.matchAll(/<span class="osess-t">([^<]*)<\/span>.*?data-mask="sid"[^>]*>([^<]*)</gs)].map((m) => [m[1], m[2]]);
    expect(heads).toEqual([["hi", "bbbb2222"], ["hi", "aaaabbbb"]]);
    expect((frag!.html.match(/<details class="osess/g) || []).length).toBe(2);
    expect(fragmentErrors(page)).toEqual([]); // grammar-check the new markup
    expect(page.errors).toEqual([]);
  });

  test("a session-id-prefix route selects that session's thread", () => {
    const older = msgPair("p1");
    const newer = msgPair("p9", { reqBody: { metadata: { user_id: SID_B } } });
    (newer.request as any).timestamp = 99999;
    const page = bootSnapshotPage(renderSnapshot([older, newer]));
    page.goto("#/session/aaaabbbb");
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(convo!.html).toContain("hello"); // the older session's reply renders
    expect(page.errors).toEqual([]);
  });

  test("thread links carry the short sid8 key — no full (maskable) uuid in the URL", () => {
    const older = msgPair("p1");
    const newer = msgPair("p9", { reqBody: { metadata: { user_id: SID_B } } });
    (newer.request as any).timestamp = 99999;
    const page = bootSnapshotPage(renderSnapshot([older, newer]));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    const m = frag!.html.match(/href="#\/session\/([^"]+)"/);
    expect(m).not.toBeNull();
    const key = decodeURIComponent(m![1]);
    expect(key).toMatch(/^[0-9a-f]{8}\|/); // sid8|grouping, not the full uuid
    expect(key).not.toContain("-");
    page.goto("#/session/" + m![1]); // and the short link resolves
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(convo!.html).toContain("hello");
    expect(page.errors).toEqual([]);
  });

  test("outline rows carry sectioned tips, an ask folds its steps, and the id copies with feedback", () => {
    const other = msgPair("p9", { reqBody: { metadata: { user_id: SID_B } } });
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), other]));
    page.goto("#/session/aaaabbbb");
    const html = page.els["threads"].innerHTML as string;
    // The chevron on an ask explains itself, apart from the row's own tip.
    expect(html).toContain('class="ofold"><svg');
    // Tips read content, a divider (---), then the metrics.
    expect(html).toMatch(/data-tip="hi\n---\nasked: /);
    expect(html).toMatch(/\nsteps: 1\t≈\$/);
    // The sid copy goes through the feedback handler, not a bare writeText.
    expect(html).toContain("copySessSid(event, this)");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a session with exactly one chat absorbs it into the header (no chat card)", () => {
    const older = msgPair("p1");
    const newer = msgPair("p9", { reqBody: { metadata: { user_id: SID_B } } });
    (newer.request as any).timestamp = 99999;
    const page = bootSnapshotPage(renderSnapshot([older, newer]));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    // session -> chat said the same thing twice: the header IS the chat now
    const open = frag!.html.slice(frag!.html.indexOf('class="osess selected"'));
    expect(open.slice(0, open.indexOf("</details>"))).not.toContain("orow-thread");
    // the other session's one chat is a row, so it can be opened
    page.goto("#/session/aaaabbbb");
    expect(page.els["threads"].innerHTML).toMatch(/data-sid="bbbb2222[^>]*>.*?class="orow orow-thread"[^>]*>.*?Main session</s);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });
});

describe("outline tool labels", () => {
  test("a tool-only assistant turn names its tools instead of a dead 'tools…'", () => {
    const p = msgPair("p1", {
      resBody: {
        content: [{ type: "tool_use", name: "Bash", id: "tu1", input: { command: "ls -la" } }],
        stop_reason: "tool_use",
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    expect(threads!.html).toMatch(/class="tname">Bash</); // named the tool, colorized
    expect(threads!.html).not.toContain("tools…"); // the old dead fallback is gone
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("spawn tools name the agent type and goal, purple-tinted", () => {
    const p = msgPair("p1", {
      resBody: {
        content: [{ type: "tool_use", name: "Agent", id: "t1", input: { subagent_type: "general-purpose", description: "map repo" } }],
        stop_reason: "tool_use",
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    expect(threads!.html).toContain('tname tname-agent">Agent</span> general-purpose · map repo');
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("multiple distinct tools are listed, capped with +N", () => {
    const p = msgPair("p1", {
      resBody: {
        content: [
          { type: "tool_use", name: "Read", id: "t1", input: { file_path: "a" } },
          { type: "tool_use", name: "Edit", id: "t2", input: { file_path: "a" } },
          { type: "tool_use", name: "Bash", id: "t3", input: { command: "x" } },
          { type: "tool_use", name: "Grep", id: "t4", input: { pattern: "y" } },
        ],
        stop_reason: "tool_use",
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    // "ToolName object" items: file tools name what they touched; 3 shown,
    // remainder counted
    expect(threads!.html).toContain('Read</span> a');
    expect(threads!.html).toContain('Edit</span> a');
    expect(threads!.html).toContain('Bash</span> x');
    expect(threads!.html).toContain(", +1");
    expect(fragmentErrors(page)).toEqual([]);
  });
});

// The turn grammar: the ask has the ground, work is one line per step, the
// final answer is never folded, and every step's address opens its request.
describe("turn grammar", () => {
  const busy = msgPair("p1", {
    reqBody: { messages: [
      { role: "user", content: "tidy the parser" },
      { role: "assistant", content: [
        { type: "tool_use", name: "Read", id: "r1", input: { file_path: "a.ts" } },
        { type: "tool_use", name: "Read", id: "r2", input: { file_path: "b.ts" } },
        { type: "tool_use", name: "Read", id: "r3", input: { file_path: "a.ts" } },
        { type: "tool_use", name: "Bash", id: "b1", input: { command: "bun test" } },
        { type: "tool_use", name: "Skill", id: "s1", input: { skill: "review" } },
      ] },
      { role: "user", content: ["r1", "r2", "r3", "b1", "s1"].map((id) => ({ type: "tool_result", tool_use_id: id, content: "ok", is_error: id === "b1" })) },
    ] },
    resBody: { content: [{ type: "text", text: "word ".repeat(2000) }], stop_reason: "end_turn" },
  });
  const convoOf = (pairs: TracePair[]) => {
    const page = bootSnapshotPage(renderSnapshot(pairs));
    page.goto("#/session");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
    return page.els["convo"].innerHTML as string;
  };

  test("several plain calls in one step read as a sentence; a skill keeps its own line", () => {
    const convo = convoOf([busy]);
    // the same file read twice is one file
    expect(convo).toContain('<span class="fold-title">Read 2 files, ran 1 command</span>');
    expect(convo).toContain('<span class="fold-title">Skill review</span>');
    expect(convo).toContain('<span class="err">1 error</span>');
    // the calls themselves are inside, each with its own input and result
    expect((convo.match(/class="fold fold-tool[^"]*"/g) || []).length).toBe(4);
  });

  test("a final answer is never folded or boxed, however long; a long result is", () => {
    const convo = convoOf([busy]);
    const final = convo.slice(convo.indexOf('class="turn turn-assistant final'));
    expect(final).toContain("word word word");
    expect(final).not.toContain("msg-box");
    expect(final).toContain('class="receipt"');
  });

  test("only the human's ask has a ground, and nothing wears a role bar", () => {
    const convo = convoOf([busy]);
    expect((convo.match(/<div class="ask">/g) || []).length).toBe(1);
    expect(convo).not.toMatch(/>(user|assistant)</i);
  });

  test("a step's address opens its request in place, and is a link to the step", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1"), loopPairWithTool()]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML as string;
    expect(convo).toMatch(/<a class="addr" href="#\/session\/[^"]+\/~1\.2" data-open="p7"/);
    const link = { dataset: { open: "p7" }, getAttribute: () => "#/session/x/~1.2" };
    for (const f of page.els["convo"].listeners.click || []) {
      f({ target: { closest: (sel: string) => (sel === "a.addr[data-open]" ? link : null) }, preventDefault() {} });
    }
    expect(page.body.classList.contains("detail-open")).toBe(true);
    expect(page.body.classList.contains("view-session")).toBe(true); // still reading
    expect(page.els["detail"].innerHTML).toContain('class="d-addr mono">1.2<');
    // Esc closes the evidence and nothing else
    page.fireKey("Escape");
    expect(page.body.classList.contains("detail-open")).toBe(false);
    expect(page.body.classList.contains("view-session")).toBe(true);
    expect(page.errors).toEqual([]);
  });

  test("a result is read inside its call: a skill body posted behind it brings no loose rows and no ask", () => {
    const convo = convoOf([msgPair("p1", {
      reqBody: { messages: [
        { role: "user", content: "ship it" },
        { role: "assistant", content: [{ type: "tool_use", name: "Skill", id: "s1", input: { skill: "deploy" } }] },
        { role: "user", content: [
          { type: "tool_result", tool_use_id: "s1", content: "Launching skill: deploy" },
          { type: "text", text: "Base directory for this skill: /s/deploy\n\n# deploy" },
        ] },
        { role: "system", content: [
          { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "mcp__x__one" } } },
          { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "mcp__x__two" } } },
        ] },
      ] },
      resBody: { content: [{ type: "text", text: "shipped" }], stop_reason: "end_turn" },
    })]);
    expect((convo.match(/<div class="ask">/g) || []).length).toBe(1);
    expect((convo.match(/Launching skill: deploy/g) || []).length).toBe(1);
    expect(convo).toContain('<span class="fold-title">Skill</span>');
    expect(convo).not.toContain('fold-title">tool_result');
    expect(convo).toContain("2 tools added · mcp__x__one, mcp__x__two");
  });

  test("Escape at rest never leaves the view", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    for (const view of ["session", "context", "requests"]) {
      page.goto("#/" + view);
      for (let i = 0; i < 4; i++) page.fireKey("Escape");
      expect(page.body.classList.contains("view-" + view)).toBe(true);
    }
    expect(page.errors).toEqual([]);
  });

  test("a request whose reply matched no turn still counts toward the ask it served", () => {
    // p1's reply was edited before it entered the history p2 re-sent
    const p1 = msgPair("p1", { resBody: { content: [{ type: "tool_use", name: "Bash", id: "gone", input: { command: "x" } }], stop_reason: "tool_use" } });
    const p2 = msgPair("p2", {
      reqBody: { messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "kept", input: { command: "y" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "kept", content: "ok" }] },
      ] },
      resBody: { content: [{ type: "text", text: "done" }] },
    });
    const convo = convoOf([p1, p2]);
    expect(convo).toContain("unattributed");
    // both requests, $0.0018 each, not just the one that could be placed
    expect(convo).toMatch(/class="receipt"[^>]*><span>2 steps · 1 tool call · [\d.]+s · \$0\.0035/);
  });
});

// The conversation was dominated by SYSTEM blocks: Claude Code stacks the
// same nudges onto almost every step. They fold to one summarized line, the
// human's own prompt text never does, and the rail drops the rows for a dot.
describe("harness notes fold to one line", () => {
  const NUDGE = "Only you see that command's output — the user's terminal shows at most a few lines of it.\n\n" +
    "<total_tokens>14887549 tokens left</total_tokens>\n\n" +
    "Proactive output style is active. Execute autonomously.";
  const p = msgPair("p1", {
    reqBody: {
      messages: [
        { role: "user", content: "please fix the bug\n<system-reminder>\nCodebase and user instructions are shown below.\n" + "x".repeat(3000) + "\n</system-reminder>" },
        { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t1", input: { command: "bun test" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        { role: "system", content: NUDGE },
      ],
    },
    resBody: { content: [{ type: "text", text: "fixed it" }], stop_reason: "end_turn" },
  });

  test("a role:system nudge folds to one line, hidden behind a count that shows it in place", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain('class="fold fold-sys"');
    expect(convo).toContain("3 harness notes");
    expect(convo).toContain("terminal caveat");
    expect(convo).toContain("14.89m tokens left");
    // it repeats every step, so it does not sit between the steps
    expect(convo).toContain('class="turn turn-sys nudge"');
    expect(getLiveHtml({})).toContain(".nudge { display: none; }");
    // hidden is never silent: the facts line counts it and is the control
    expect(page.els["session-chips"].innerHTML).toMatch(/onclick="toggleNotes\(\)"[^>]*>1 harness note hidden, show</);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a reminder appended to a prompt folds; the prompt itself never does", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const convo = page.els["convo"].innerHTML;
    expect(convo).toContain("please fix the bug");
    expect(convo).toContain("project instructions · 3.0k chars");
    // the prompt renders as itself; the 3k reminder sits behind a closed fold
    expect(convo).toContain('<div class="msg-text">please fix the bug</div>');
    expect(convo).not.toContain('<details open class="fold fold-sys"');
    expect(page.errors).toEqual([]);
  });

  test("the outline has no row for a harness note", () => {
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/session");
    const threads = page.els["threads"].innerHTML;
    expect(threads).not.toContain("Only you see that command");
    expect((threads.match(/<a class="orow/g) || []).length).toBe(3); // ask, step, answer
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });
});

describe("harness-authored messages", () => {
  test("a recap prompt wears the sys tag in outline and convo, never the human ring", () => {
    const recap = "The user stepped away and is coming back. Recap in under 40 words.";
    const p1 = msgPair("p1");
    const p2 = msgPair("p2", {
      reqBody: {
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: [{ type: "text", text: "hello" }] },
          { role: "user", content: recap },
        ],
      },
      resBody: { content: [{ type: "text", text: "recap answer" }] },
    });
    const page = bootSnapshotPage(renderSnapshot([p1, p2]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    expect(threads!.html).toContain('sys-tag">recap</span>');
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    // in the conversation it is a named faint line, never on the ask's ground
    expect(convo!.html).toMatch(/class="turn turn-user turn-harness".*?class="fold-title">Recap</s);
    expect((convo!.html.match(/<div class="ask">/g) || []).length).toBe(1);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });
});

describe("model epochs rendering", () => {
  test("a /model switch renders epoch rows in the pane and a divider in the convo", () => {
    const first = { role: "user", content: "hi" };
    const r1 = msgPair("p1", { reqBody: { model: "claude-fable-5" }, resBody: { model: "claude-fable-5" } });
    const r2 = msgPair("p2", {
      reqBody: {
        model: "claude-opus-4-8",
        messages: [first, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "again" }],
      },
      resBody: { model: "claude-opus-4-8", content: [{ type: "text", text: "hello again" }] },
    });
    const page = bootSnapshotPage(renderSnapshot([r1, r2]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    // the switch is one row, where it happened; the first model is a fact of
    // the thread, not an event
    expect((threads!.html.match(/class="orow orow-model"/g) || []).length).toBe(1);
    expect(threads!.html).toMatch(/orow-model"[^>]*>.*?<span class="ot">opus-4-8/s);
    expect(page.els["session-chips"].innerHTML).toContain("fable-5 +1");
    // addresses count asks, 1-based and unpadded, the answer under its ask
    const addrs = [...threads!.html.matchAll(/<span class="oa">([\d.]*)<\/span>/g)].map((m) => m[1]);
    expect(addrs).toEqual(["1", "1.1", "", "2", "2.1"]);
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(convo!.html).toMatch(/turn-mark mark-model".*?Model changed to opus-4-8/s); // a line at the switch
    expect(convo!.html).toContain("opus-4-8");
    // the margin prints the same addresses in the same format
    const margin = [...convo!.html.matchAll(/<a class="addr"[^>]*>([\d.]+)</g)].map((m) => m[1]);
    expect(margin).toEqual(["1", "1.1", "2", "2.1"]);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a session header is its first ask, its id and when: no kind label, no model chip", () => {
    const SID_B = JSON.stringify({ session_id: "bbbb2222-cccc-dddd-eeee-ffff00002222" });
    const a = msgPair("p1");
    const b = msgPair("p9", { reqBody: { metadata: { user_id: SID_B }, messages: [{ role: "user", content: "the second session" }] } });
    (b.request as any).timestamp = 99999;
    const page = bootSnapshotPage(renderSnapshot([a, b]));
    page.goto("#/session");
    const frag = page.fragments.filter((f) => f.id === "threads").pop();
    const head = frag!.html.slice(frag!.html.indexOf("<summary"), frag!.html.indexOf("</summary>"));
    expect(head).toContain('<span class="osess-t">the second session</span>');
    expect(head).toContain(">bbbb2222</span>");
    expect(head).toMatch(/<span class="os">\d{2}-\d{2} \d{2}:\d{2}<\/span>$/);
    expect(head).toContain("data-tip=");      // the rollup is the hover
    expect(head).toContain("models: opus-4-6");
    expect(head.replace(/data-tip="[^"]*"/, "")).not.toContain("opus");
    expect(page.errors).toEqual([]);
  });

  test("single-model threads render no epoch rows and no dividers", () => {
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(threads!.html).not.toContain("tepoch");
    expect(convo!.html).not.toContain("epoch-mark");
    expect(page.errors).toEqual([]);
  });
});

describe("compact boundary rendering (session-tab round 10)", () => {
  test("a /compact renders a rail cut row, a convo divider, and tags the summary turn", () => {
    const SUM = "This session is being continued from a previous conversation that ran out of context. The summary covers </script> earlier [1m work.";
    const pre: Record<string, unknown>[] = [];
    for (let i = 0; i <= 7; i++) {
      pre.push({ role: "user", content: "question " + i });
      if (i < 7) pre.push({ role: "assistant", content: [{ type: "text", text: "reply " + i }] });
    }
    const p1 = msgPair("c1", { reqBody: { messages: pre }, resBody: { content: [{ type: "text", text: "reply 7" }] } });
    const p2 = msgPair("c2", { reqBody: { messages: [{ role: "user", content: SUM }] }, resBody: { content: [{ type: "text", text: "welcome back" }] } });
    const page = bootSnapshotPage(renderSnapshot([p1, p2]));
    page.goto("#/session");
    const th = page.els["threads"].innerHTML;
    const cv = page.els["convo"].innerHTML;
    // outline: the cut row on the rail, spelling out the context collapse
    expect(th).toMatch(/class="orow orow-cut"[^>]*>.*?<span class="ot">Compacted<\/span>/s);
    expect(th).toContain("messages: 15 to 1");
    // convo: the line at the cut, then the summary named as the harness's
    expect(cv).toMatch(/turn-mark mark-cut".*?Context compacted<\/a> · 15 to 1 messages/s);
    expect(cv).toContain('class="fold-title">Continuation summary</span>');
    // hostile summary content stays escaped through the new markup
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });
});

describe("rewind boundaries and failed-request runs", () => {
  const u = (s: string) => ({ role: "user", content: s });
  const a = (s: string) => ({ role: "assistant", content: [{ type: "text", text: s }] });

  test("a rewind renders a 'rewound' boundary row, not 'compacted'", () => {
    const grown: any[] = [u("start here")];
    for (let i = 0; i < 7; i++) grown.push(a("reply " + i), u("question " + (i + 1)));
    const pPre = msgPair("p1", { reqBody: { messages: grown }, resBody: { content: [{ type: "text", text: "old tip" }] } });
    const pNew = msgPair("p2", {
      reqBody: { messages: [u("start here"), a("fresh start"), u("a new question")] },
      resBody: { content: [{ type: "text", text: "a new answer" }] },
    });
    const page = bootSnapshotPage(renderSnapshot([pPre, pNew]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    expect(threads!.html).toMatch(/class="orow orow-cut"[^>]*>.*?<span class="ot">Rewound</s);
    expect(threads!.html).not.toContain('<span class="ot">Compacted<');
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(convo!.html).toContain("History stepped back</a>");
    expect(convo!.html).toContain("a new answer"); // the live branch renders
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a 429 retry storm collapses into one ordered error run row", () => {
    const hist2 = [u("q one"), a("r1"), u("q two")];
    const ok1 = msgPair("p1");
    const mk429 = (id: string) =>
      msgPair(id, {
        reqBody: { messages: hist2 },
        resBody: undefined as any,
      });
    const f1 = mk429("p2");
    const f2 = mk429("p3");
    const f3 = mk429("p4");
    for (const f of [f1, f2, f3]) {
      (f.response as any).status = 429;
      (f.response as any).body = { error: { type: "engine_overloaded_error", message: "overloaded" } };
    }
    const ok2 = msgPair("p5", { reqBody: { messages: hist2 }, resBody: { content: [{ type: "text", text: "r2" }] } });
    const page = bootSnapshotPage(renderSnapshot([ok1, f1, f2, f3, ok2]));
    page.goto("#/session");
    const threads = page.fragments.filter((f) => f.id === "threads").pop();
    // one collapsed run, not three tail rows
    expect(threads!.html.match(/class="orow orow-err"/g)!.length).toBe(1);
    expect(threads!.html).toContain("3 failed requests");
    expect(threads!.html).toContain("429 engine_overloaded_error");
    // ordered: the run sits before the retry's turn, not dumped at the tail
    expect(threads!.html.indexOf("orow-err")).toBeLessThan(threads!.html.indexOf(">r2<"));
    const convo = page.fragments.filter((f) => f.id === "convo").pop();
    expect(convo!.html).toContain("turn-mark mark-err");
    expect(convo!.html).toContain("3 failed requests");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });
});

describe("find in session (toolbar)", () => {
  test("the session view carries the find group and its keyboard contract", () => {
    const html = renderSnapshot([msgPair("p1")]);
    // The static chrome: a find group with the input + count slot, session-only.
    expect(html).toContain('id="tb-find"');
    expect(html).toContain('id="sfind"');
    expect(html).toContain('id="sfind-count"');
    // what was found is a list, in the outline's place
    expect(html).toContain('id="finds"');
    expect(html).toContain(".view-session #tb-find { display: flex; }");
    // The live status bar participates in layout instead of covering content.
    expect(html).toContain(".pulse-on #pulse { display: flex; }");
    // The page still boots clean with the new script block.
    const page = bootSnapshotPage(renderSnapshot([msgPair("p1")]));
    page.goto("#/session");
    expect(page.errors).toEqual([]);
  });
});

describe("context boundaries on the replay timeline", () => {
  test("a compaction gets its own mark in the harness lane", () => {
    const long: { role: string; content: unknown }[] = [];
    for (let i = 0; i < 12; i++) {
      long.push({ role: "user", content: "prompt " + i });
      long.push({ role: "assistant", content: [{ type: "text", text: "reply " + i }] });
    }
    const before = msgPair("k1", { reqBody: { messages: long } });
    const after = msgPair("k2", {
      reqBody: { messages: [{ role: "user", content: "This session is being continued from a previous conversation. Summary." }] },
    });
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [before, after] }) });
    page.goto("#/session/aaaabbbb/@k1..k2");
    const body = page.els["rp-lanes-body"].innerHTML as string;
    // The cut is amber on both surfaces — one compaction, one class.
    expect(body).toContain('class="rp-mark cut"');
    expect((body.match(/rp-mark/g) || []).length).toBe(1);
    expect(body).toContain('data-lane="harness"');
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });
});

// One thread, two working loops, TEN MINUTES apart: the human answered the
// first reply after a coffee. The gap is the axis's own idle — nothing on
// this thread's wire between 1002 and 1600 — which is what the compressed
// break is for, and the reply/answer branch of the loop row.
function twoLoops(): TracePair[] {
  const b1 = msgPair("b1", {
    reqBody: { messages: [{ role: "user", content: "one" }] },
    resBody: { content: [{ type: "text", text: "hello" }] },
  });
  const b2 = msgPair("b2", {
    reqBody: {
      messages: [
        { role: "user", content: "one" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "two" },
      ],
    },
    resBody: { content: [{ type: "text", text: "done" }] },
  });
  (b1.request as { timestamp: number }).timestamp = 1000;
  (b1.response as { timestamp: number }).timestamp = 1002;
  (b2.request as { timestamp: number }).timestamp = 1600;
  (b2.response as { timestamp: number }).timestamp = 1602;
  return [b1, b2];
}

// The strip is the trace's SHAPE: five lanes over wall-clock, drawn from
// sessionLanes. Its markup is built from captured wire content (tool names,
// agent labels, the human's own words), so it gets the same hostile-fixture
// grammar treatment as every other generated fragment.
describe("the trajectory strip (#rp-lanes)", () => {
  const AGENT_SYS = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
  const PROMPT = "Explore </script><script>alert(1)</script> and report [1mback[0m";
  const TASK = {
    type: "tool_use",
    id: "tu_a",
    name: "Task",
    input: { subagent_type: "Explore", description: "<img src=x onerror=alert(2)>", prompt: PROMPT },
  };
  const BASH = { type: "tool_use", id: "tu_b", name: "Bash", input: { command: "bun test" } };
  const HEAD = "map the repo [1mfast[0m & <b>well</b>";

  // p1 calls Bash -> p2 (result in) spawns a subagent -> a1 is the child ->
  // p4 fails 429 -> p5 is the retry that answers.
  function fixture(): TracePair[] {
    const h1 = [{ role: "user", content: HEAD }];
    const h2 = [...h1, { role: "assistant", content: [BASH] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_b", content: "ok" }] }];
    const h3 = [...h2, { role: "assistant", content: [TASK] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_a", content: "done" }] }];
    const p1 = msgPair("p1", { reqBody: { messages: h1 }, resBody: { content: [BASH], stop_reason: "tool_use" } });
    const p2 = msgPair("p2", { reqBody: { messages: h2 }, resBody: { content: [TASK], stop_reason: "tool_use" } });
    const a1 = msgPair("p3", {
      reqBody: { system: [{ type: "text", text: AGENT_SYS }], messages: [{ role: "user", content: [{ type: "text", text: PROMPT }] }] },
      resBody: { content: [{ type: "text", text: "child reply" }] },
    });
    const p4 = msgPair("p4", { reqBody: { messages: h3 } });
    (p4.response as { status: number }).status = 429;
    (p4.response as { body: unknown }).body = { error: { type: "overloaded_error", message: "slow down" } };
    const p5 = msgPair("p5", { reqBody: { messages: h3 }, resBody: { content: [{ type: "text", text: "all done" }] } });
    return [p1, p2, a1, p4, p5];
  }

  test("replaying, the strip draws every lane and its gutter, and parses", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.goto("#/session/aaaabbbb/@p5"); // an @anchor enters replay paused
    const gut = page.els["rp-gut"].innerHTML as string;
    const body = page.els["rp-lanes-body"].innerHTML as string;
    // The gutter names every lane — a lane whose meaning is unstated is
    // decoration (and the geometry is fixed, so none of them can vanish).
    for (const l of ["asks", "model", "tools", "agents", "harness"]) expect(gut).toContain(">" + l + "<");
    for (const l of ["turns", "model", "tools", "agents", "harness"]) expect(body).toContain('data-lane="' + l + '"');
    // ONE turn block: the human's own working loop, numbered, jumping to
    // its prompt. A subagent's head is the parent model's dispatch text,
    // not a person's — it rides the agents lane (sessionLanes skips
    // threads with agentOf). No bare points remain.
    expect((body.match(/rp-span rp-turn/g) || []).length).toBe(1);
    expect(body).toContain('class="rp-lbl i">1<');
    expect(body).toContain("data-rpj=");
    expect(body).not.toContain("rp-point");
    expect((body.match(/rp-span model/g) || []).length).toBe(4); // p1 p2 p5 + the child's own
    // the Bash gap is a tools span carrying its initials AND its name
    expect(body).toContain("rp-span tools");
    expect(body).toContain('class="rp-lbl i">B<');
    expect(body).toContain('class="rp-lbl n">Bash<');
    // the verified spawn is an agent span; the 429 is a harness mark
    expect(body).toContain("rp-span agent");
    expect(body).toContain('class="rp-mark err"');
    // every span is clickable and carries a tip
    expect(body).toContain("data-rpt=");
    expect(body).toContain("data-tip=");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  // Rev 3: the strip is the session view's OVERVIEW — it draws without a
  // replay running; only replay's own chrome (loop row, transport, veil,
  // playhead) waits for body.replaying.
  test("not replaying, the strip still draws — it is the session's overview", () => {
    const html = renderSnapshot(fixture());
    expect(html).toContain('id="rp-lanes"');
    expect(html).toContain('data-depth="map"');
    const page = bootSnapshotPage(html);
    page.goto("#/session");
    expect(page.body.classList.contains("replaying")).toBe(false);
    const body = page.els["rp-lanes-body"].innerHTML as string;
    for (const l of ["turns", "model", "tools", "agents", "harness"]) expect(body).toContain('data-lane="' + l + '"');
    // At rest it is ccx's tape: a cell per step under the outline's
    // addresses, orange for a prompt, and the clock one click away.
    const tape = page.els["tape"].innerHTML as string;
    const steps = [...tape.matchAll(/data-tip="(\d+\.\d+)/g)].map((m) => m[1]!);
    expect(steps.length).toBeGreaterThan(2);
    expect(new Set(steps).size).toBe(steps.length);
    const outline = page.els["threads"].innerHTML as string;
    for (const at of steps) expect(outline).toContain(">" + at + "<");
    expect(tape).toContain('<i class="u"');
    expect(tape).toContain('class="tape-more"');
    expect(page.els["replay-bar"].classList.contains("rp-full")).toBe(false);
    expect(page.els["rp-gut"].innerHTML).toContain('class="rp-clps" aria-expanded="false" aria-label="Fold the clock"');
    expect(page.els["replay-bar"].classList.contains("rp-empty")).toBe(false);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  // Rev 4: the bar is the session's MINIMAP — synced with the turns.
  test("turns carry data-ts, the reading marker exists, and a bar click does NOT enter replay", () => {
    const html = renderSnapshot(fixture());
    expect(html).toContain('id="rp-read"');   // the reading marker element
    expect(html).not.toContain('id="rp-now"'); // the loop row is gone (rev 4)
    const page = bootSnapshotPage(html);
    page.goto("#/session");
    // every rendered turn carries its wall-clock for the sync
    expect(String(page.els["convo"].innerHTML)).toContain('data-ts="');
    // a click on the track outside replay navigates; it must not replay
    const down = (page.els["rp-lanes-track"].listeners.pointerdown || [])[0];
    expect(typeof down).toBe("function");
    down({ target: { closest: () => ({ dataset: { rpt: "1005000" } }) }, pointerId: 1 });
    expect(page.body.classList.contains("replaying")).toBe(false);
    const up = (page.els["rp-lanes-track"].listeners.pointerup || [])[0];
    if (up) up({});
    expect(page.body.classList.contains("replaying")).toBe(false);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the chevron opens every lane and the choice survives a strip re-render", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.goto("#/session");
    const gut = page.els["rp-gut"];
    const bar = page.els["replay-bar"];
    const click = (gut.listeners.click || [])[0];
    expect(typeof click).toBe("function");
    click({ target: { closest: (sel: string) => (sel === ".rp-clps" ? {} : null) } });
    expect(bar.classList.contains("rp-full")).toBe(true);
    // the chevron redrew with its state
    expect(page.els["rp-gut"].innerHTML).toContain('aria-expanded="true" aria-label="Fold the clock"');
    click({ target: { closest: (sel: string) => (sel === ".rp-clps" ? {} : null) } });
    expect(bar.classList.contains("rp-full")).toBe(false);
    expect(page.els["rp-gut"].innerHTML).toContain('aria-expanded="false"');
    expect(page.errors).toEqual([]);
  });

  test("the strip carries a clock row, ghosts every other thread, and dims the future", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    // The stub's default 100px track fits one tick by the 72px rule; give
    // the frame a real width so the ruler has something to rule.
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 1400, top: 0, height: 24 });
    page.goto("#/session/aaaabbbb/@p1");
    // the clock row: labelled in the gutter like every other lane, ticks in
    // local wall-clock
    expect(page.els["rp-gut"].innerHTML).toContain(">clock<");
    const axis = page.els["rp-axis"].innerHTML as string;
    expect((axis.match(/class="rp-tick/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(axis).toMatch(/\d\d:\d\d/);
    // thread focus: the subagent's own requests are not the selected loop's
    const body = page.els["rp-lanes-body"].innerHTML as string;
    expect((body.match(/rp-span model other/g) || []).length).toBe(1);
    // ...but the agent SPAN belongs to the parent that spawned it
    expect(body).toContain("rp-span agent");
    expect(body).not.toContain("rp-span agent other");
    // the veil covers the future, from the playhead to the right edge
    expect(page.els["rp-veil"].style.left).toBe("33.333%");
    // this thread worked without stopping: nothing to compress, so the axis
    // is one linear stretch and every position is what it always was
    expect(page.els["rp-breaks"].innerHTML).toBe("");
    expect(page.els["rp-axis"].innerHTML).not.toContain("⧸");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  // The axis is the SELECTED thread's own time, with its idle compressed: a
  // session that sat still for ten minutes must not spend a third of the
  // strip saying so (replay-stage.md, rev 2.2).
  test("an idle stretch compresses to a hatched break column with the skipped time named", () => {
    const page = bootSnapshotPage(renderSnapshot(twoLoops()));
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 1400, top: 0, height: 24 });
    page.goto("#/session/aaaabbbb/@b1");
    // one column, over the lanes, exactly RP_BREAK_PX of the 1400px track
    const breaks = page.els["rp-breaks"].innerHTML as string;
    expect((breaks.match(/class="rp-break"/g) || []).length).toBe(1);
    expect(breaks).toContain("width:2.000%"); // 28px of 1400
    // the clock row names what was skipped, coarsely — a break is minutes
    const axis = page.els["rp-axis"].innerHTML as string;
    // no glyph beside it: ⧸⧸ is an empty box in most fonts, and the hatch says it
    expect(axis).toContain(">10m</span>");
    // ...and the WORK is still ruled at the step its own width earns: the
    // ladder is picked per busy segment (two 2s stretches), never over the
    // 10-minute extent — which would rule the whole strip with two ticks.
    const ticks = [...axis.matchAll(/class="rp-tick[^"]*" style="left:([\d.]+)%">([^<]*)</g)];
    expect(ticks.length).toBeGreaterThanOrEqual(6);
    const labelled = ticks.filter((t) => t[2]);
    expect(labelled.length).toBeGreaterThanOrEqual(4);
    expect(labelled.every((t) => /^\d\d:\d\d:\d\d$/.test(t[2]!))).toBe(true);
    // both stretches are ruled, not just the one before the break
    expect(labelled.some((t) => Number(t[1]) < 50)).toBe(true);
    expect(labelled.some((t) => Number(t[1]) > 50)).toBe(true);
    // and the work keeps the rest: the first loop's request is no sliver
    const body = page.els["rp-lanes-body"].innerHTML as string;
    const w = body.match(/rp-span model[^"]*" data-rpt="[^"]*" style="left:[\d.]+%;width:([\d.]+)%/);
    expect(w).not.toBeNull();
    expect(Number(w![1])).toBeGreaterThan(30);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  // A cursor may stand in another thread's time, hours past this one's last
  // pair: the axis takes the cursor in as a point
  // and the stretch to it compresses. The break then touches the right edge,
  // where a centred label would hang half off the track.
  test("a break against the track's edge anchors its label inside it", () => {
    const later = msgPair("c1", { reqBody: { messages: [{ role: "user", content: "another session" }] } });
    (later.request as { timestamp: number }).timestamp = 3000;
    (later.response as { timestamp: number }).timestamp = 3002;
    const page = bootSnapshotPage(renderSnapshot([...twoLoops(), later]));
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 1400, top: 0, height: 24 });
    page.goto("#/session/aaaabbbb/@b2");
    expect(page.els["rp-axis"].innerHTML).not.toContain("at-end");
    // ⏭ on a saved run is the end of this conversation, not of the other one
    page.els["rp-end"].onclick!({});
    expect(page.els["rp-axis"].innerHTML).not.toContain("at-end");
    page.goto("#/session/aaaabbbb/@c1"); // a link into the other thread's time
    const axis = page.els["rp-axis"].innerHTML as string;
    // two skipped stretches now; the one at the edge right-aligns, so its
    // whole label is on the track
    expect((axis.match(/class="rp-bk/g) || []).length).toBe(2);
    expect(axis).toContain('class="rp-bk at-end" style="left:100.000%"');
    // the thread's own work still rules its own ticks
    expect(axis).toMatch(/class="rp-tick[^"]*" style="left:[\d.]+%">\d\d:\d\d:\d\d</);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("selecting the CHILD flips the focus: its own spans draw full", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 1400, top: 0, height: 24 });
    // at the child's end the parent's latest step is still the dispatch, so
    // the beat carries the spawn row — and its "open thread" link the key
    page.goto("#/session/aaaabbbb/@p3");
    // the axis is the parent's whole extent while the parent is selected
    expect(String(page.els["rp-time"].textContent).split(" / ")[1]).toBe("0:06");
    const link = (page.els["threads"].innerHTML as string)
      .match(/class="fold-link" href="(#\/session\/[^"]+)"/);
    expect(link).not.toBeNull();
    page.goto(link![1]!);
    // ...and re-rules to the CHILD's own two seconds when it is
    expect(String(page.els["rp-time"].textContent).split(" / ")[1]).toBe("0:02");
    const body = page.els["rp-lanes-body"].innerHTML as string;
    // the parent's three requests ghost; the child's own is the picture
    expect((body.match(/rp-span model other/g) || []).length).toBe(3);
    expect((body.match(/rp-span model/g) || []).length).toBe(4);
    // and the agent span is the SELECTED thread — never ghosted against itself
    expect(body).toContain("rp-span agent");
    expect(body).not.toContain("rp-span agent other");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("entering replay from the requests tab still draws the ruler once it is on screen", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    // The requests tab is the landing view: #session-view is display:none,
    // so the strip's first render measures a zero-width frame — no ticks, no
    // span labels. That draw must not become the cached answer.
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 0, top: 0, height: 24 });
    page.els["replay-toggle"].onclick!({});
    expect(page.els["rp-axis"].innerHTML).toBe("");
    // the hash route lands, the session view is up, and the strip re-measures
    page.els["rp-scroll"].getBoundingClientRect = () => ({ left: 0, width: 1400, top: 0, height: 24 });
    page.goto("#/session");
    page.els["rp-end"].onclick!({}); // it plays from the first ask, where nothing has landed yet
    const axis = page.els["rp-axis"].innerHTML as string;
    expect((axis.match(/class="rp-tick/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(axis).toMatch(/\d\d:\d\d/);
    expect(page.els["rp-lanes-body"].innerHTML).toContain("w24"); // labels, too
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the past fill is gone — the strip dims what has not happened instead", () => {
    const html = renderSnapshot(fixture());
    expect(html).toContain('id="rp-veil"');
    expect(html).toContain('id="rp-axis"');
    expect(html).not.toContain('id="rp-fill"');
  });

  test("a live start draws an open span; the pair that answers it retires it", () => {
    const fix = fixture();
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    // init carries the starts already in flight when the page connected
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: fix.slice(0, 4), starts: [] }) });
    page.goto("#/session/aaaabbbb/@p4");
    expect(page.els["rp-lanes-body"].innerHTML).not.toContain("rp-span model open");
    ws.onmessage!({ data: JSON.stringify({ type: "start", start: { id: "p5", url: "https://api.anthropic.com/v1/messages", method: "POST", ts: 1005 } }) });
    const open = page.els["rp-lanes-body"].innerHTML as string;
    expect(open).toContain("rp-span model open");
    expect(open).toContain("in flight");
    // the response retires the start — no double-drawn request
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[4] }) });
    expect(page.els["rp-lanes-body"].innerHTML).not.toContain("rp-span model open");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });
});

// While replaying the stage tops the threads column with the beat (what
// this step did) and the tally; the moment itself is the strip's cursor
// (the loop-row diagram was removed in rev 4). Its rows are built from
// captured wire content — tool names, previews, the model's own words —
// so it gets the hostile-fixture grammar treatment too.
describe("the replay stage (#stage)", () => {
  const PROMPT = "Explore </script><script>alert(1)</script> and report [1mback[0m";
  const TASK = {
    type: "tool_use",
    id: "tu_a",
    name: "Task",
    input: { subagent_type: "Explore", description: "<img src=x onerror=alert(2)>", prompt: PROMPT },
  };
  const BASH = { type: "tool_use", id: "tu_b", name: "Bash", input: { command: "bun test" } };
  const HEAD = "map the repo [1mfast[0m & <b>well</b>";
  const AGENT_SYS = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";

  // p1 (head, calls Bash) -> p2 (spawns a subagent) -> p3 the child -> p5 the reply.
  function fixture(): TracePair[] {
    const h1 = [{ role: "user", content: HEAD }];
    const h2 = [...h1, { role: "assistant", content: [BASH] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_b", content: "ok" }] }];
    const h3 = [...h2, { role: "assistant", content: [TASK] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_a", content: "done" }] }];
    return [
      msgPair("p1", { reqBody: { messages: h1 }, resBody: { content: [BASH], stop_reason: "tool_use" } }),
      msgPair("p2", { reqBody: { messages: h2 }, resBody: { content: [TASK], stop_reason: "tool_use" } }),
      msgPair("p3", {
        reqBody: { system: [{ type: "text", text: AGENT_SYS }], messages: [{ role: "user", content: [{ type: "text", text: PROMPT }] }] },
        resBody: { content: [{ type: "text", text: "child reply" }] },
      }),
      msgPair("p5", { reqBody: { messages: h3 }, resBody: { content: [{ type: "text", text: "all done" }] } }),
    ];
  }
  // #stage is written as part of the threads pane's html — it must lead it.
  const stageOf = (page: ReturnType<typeof bootSnapshotPage>) => {
    const th = page.els["threads"].innerHTML as string;
    const at = th.indexOf('<div id="stage">');
    return at === -1 ? "" : th.slice(at, th.indexOf('<div class="threads-sum"'));
  };

  test("replaying, the bar holds strip + transport only (no loop row) and the stage leads: beat, so far", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.goto("#/session/aaaabbbb/@p5"); // an @anchor enters replay paused
    const th = page.els["threads"].innerHTML as string;
    expect(th.indexOf('<div id="stage">')).toBe(0); // above the rail, not beside it
    const stage = stageOf(page);
    // Rev 4: the loop-row flowchart is REMOVED — the page renders no
    // #rp-now anywhere, and the rev-1 diagram stays gone too.
    expect(stage).not.toContain('id="sd"');
    expect(page.els["rp-now"]).toBeUndefined();
    expect(String(page.els["replay-bar"].innerHTML || "")).not.toContain("rp-now");
    // the beat names the turn it is showing (the outline's own numbering)
    expect(stage).toMatch(/<span class="sb-turn mono">1\.\d+<\/span>/);
    expect(stage).toContain("all done"); // the reply's first line
    // the loop's head — which task this step serves — and its chapter seek
    expect(stage).toContain('class="sb-head" data-rpchap="0"');
    expect(stage).toContain("map the repo");
    // the tally: which tools were called and how often, as of the cursor
    expect(stage).toContain('class="st-sofar"');
    expect(stage).toContain("Bash 1");
    expect(stage).toContain("1 agent");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a spawn step's beat row links to the reconstructed child thread", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    // At the child's end the parent's latest step is still the dispatch, and
    // the child thread now exists — so the row can actually point at it.
    page.goto("#/session/aaaabbbb/@p3");
    const stage = stageOf(page);
    expect(stage).toContain('class="sb-row spawn"');
    expect(stage).toContain("open thread");
    expect(stage).toMatch(/class="fold-link" href="#\/session\//);
    // hostile spawn content stays escaped through the new markup
    expect(stage).not.toContain("<img src=x");
    expect(stage).toContain("&lt;img src=x");
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("Escape peels present, then replay — and the stage goes with replay", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.goto("#/session/aaaabbbb/@p5");
    expect(page.body.classList.contains("replaying")).toBe(true);
    page.fireKey("f");
    expect(page.body.classList.contains("present")).toBe(true);
    // one Escape drops the presentation and KEEPS the replay
    page.fireKey("Escape");
    expect(page.body.classList.contains("present")).toBe(false);
    expect(page.body.classList.contains("replaying")).toBe(true);
    expect(page.els["threads"].innerHTML).toContain('<div id="stage">');
    // the second exits replay, and the stage is torn down with it
    page.fireKey("Escape");
    expect(page.body.classList.contains("replaying")).toBe(false);
    expect(page.els["threads"].innerHTML).not.toContain('<div id="stage">');
    expect(page.errors).toEqual([]);
  });
});

// Replay TAILS a live run: a landed pair moves a cursor that was sitting at
// the live edge, and leaves one that was not alone. The rule is the convo's
// own (ui.md 3): stick when you're there, never yank when you're not.
describe("replay tails the live session", () => {
  const BASH = { type: "tool_use", id: "tu_b", name: "Bash", input: { command: "bun test" } };

  // p1 (calls Bash) -> p2 -> p3, then p5 lands while the page is replaying.
  function fixture(): TracePair[] {
    const h1 = [{ role: "user", content: "map the repo" }];
    const h2 = [...h1, { role: "assistant", content: [BASH] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_b", content: "ok" }] }];
    return [
      msgPair("p1", { reqBody: { messages: h1 }, resBody: { content: [BASH], stop_reason: "tool_use" } }),
      msgPair("p2", { reqBody: { messages: h2 }, resBody: { content: [{ type: "text", text: "one" }] } }),
      msgPair("p3", { reqBody: { messages: h2 }, resBody: { content: [{ type: "text", text: "two" }] } }),
      msgPair("p5", { reqBody: { messages: h2 }, resBody: { content: [{ type: "text", text: "all done" }] } }),
    ];
  }
  // #rp-time reads "<local clock> · +<offset> / <length>" — the cursor's
  // position on the tape, which is what "did it follow" means.
  const offsetOf = (page: ReturnType<typeof bootPage>) =>
    String(page.els["rp-time"].textContent).split("\u00b7 ")[1];
  // The absolute half of the same readout: the wall-clock instant the cursor
  // sits on (unchanged by anything that only moves the tape's edges) and the
  // tape's length.
  const clockOf = (page: ReturnType<typeof bootPage>) =>
    String(page.els["rp-time"].textContent).split(" \u00b7 ")[0];
  const lengthOf = (page: ReturnType<typeof bootPage>) =>
    String(page.els["rp-time"].textContent).split(" / ")[1];

  function live() {
    const fix = fixture();
    const page = bootPage(getLiveHtml({}));
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: fix.slice(0, 3), starts: [] }) });
    return { fix, page, ws };
  }

  // Rev 3: the overview strip is live even without a replay running.
  test("a pair landing while the session view is open, not replaying, grows the strip", () => {
    const { fix, page, ws } = live();
    page.goto("#/session");
    expect(page.body.classList.contains("replaying")).toBe(false);
    const before = String(page.els["rp-lanes-body"].innerHTML);
    expect(before).toContain("rp-span model");
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[3] }) });
    // the axis grew to the new pair's end, so every span repositioned — the
    // strip re-rendered without a replay running
    const after = String(page.els["rp-lanes-body"].innerHTML);
    expect(after).not.toBe(before);
    expect(after).toContain("rp-span model");
    expect(page.body.classList.contains("replaying")).toBe(false);
    expect(page.errors).toEqual([]);
  });

  // Which step the stage is showing.
  const stageAt = (page: any) => /<span class="sb-turn mono">([\d.]+)</.exec(page.els["threads"].innerHTML)?.[1];

  test("a pair landing while the cursor is AT the edge advances it", () => {
    const { fix, page, ws } = live();
    page.goto("#/session/aaaabbbb/@p3"); // p3's end IS the live edge
    const stageOnly = () => String(page.els["threads"].innerHTML).split('<a class="orow')[0]!;
    const before = stageOnly();
    expect(offsetOf(page)).toBe("+0:04 / 0:04");
    expect(page.els["rp-live"].innerHTML).toContain("at-edge");
    page.els["convo"].scrollTop = page.els["convo"].scrollHeight; // reading the newest turn
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[3] }) });
    // the cursor followed: still at the edge, and the tape is longer
    expect(offsetOf(page)).toBe("+0:06 / 0:06");
    expect(page.els["rp-live"].innerHTML).toContain("at-edge");
    // the stage moved to the new step with it
    const stage = page.els["threads"].innerHTML as string;
    expect(before).toContain('id="stage"');
    expect(before).not.toContain("all done");
    expect(stageOnly()).toContain("all done");
    expect(stage.indexOf('id="stage"')).toBeLessThan(stage.indexOf("orow"));
    // the convo's bottom IS the moment, and the reader was there
    expect(page.els["convo"].scrollTop).toBe(page.els["convo"].scrollHeight);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a pair landing while the reader is BEHIND moves nothing", () => {
    const { fix, page, ws } = live();
    page.goto("#/session/aaaabbbb/@p1"); // two pairs back from the edge
    const step = stageAt(page);
    expect(offsetOf(page)).toBe("+0:02 / 0:04");
    expect(page.els["rp-live"].innerHTML).toContain("rp-live-btn"); // the snap-back
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[3] }) });
    // the strip grew; neither the cursor nor the stage moved
    expect(offsetOf(page)).toBe("+0:02 / 0:06");
    expect(stageAt(page)).toBe(step);
    expect(page.errors).toEqual([]);
  });

  test("a tail advance rebuilds the session view ONCE, at the new cursor", () => {
    const { fix, page, ws } = live();
    page.goto("#/session/aaaabbbb/@p3");
    const before = page.fragments.filter((f) => f.id === "threads").length;
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[3] }) });
    // The tail moves the cursor and then renders: rendering first would
    // build the whole view twice per landed pair, once at a cursor already
    // gone.
    expect(page.fragments.filter((f) => f.id === "threads").length - before).toBe(1);
    expect(page.errors).toEqual([]);
  });

  test("a pair that changes no step advances the cursor and leaves the stage", () => {
    const { page, ws } = live();
    page.goto("#/session/aaaabbbb/@p3");
    const step = stageAt(page);
    // A count_tokens probe lands at the edge: it is on the tape, it is not a
    // step.
    const probe = msgPair("p6");
    (probe.request as { url: string }).url = "https://api.anthropic.com/v1/messages/count_tokens";
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: probe }) });
    expect(offsetOf(page)).toBe("+0:07 / 0:07"); // the cursor still followed
    expect(stageAt(page)).toBe(step);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a reader who scrolled up keeps their place while the cursor follows", () => {
    const { fix, page, ws } = live();
    page.goto("#/session/aaaabbbb/@p3");
    page.els["convo"].scrollTop = 0; // reading history
    ws.onmessage!({ data: JSON.stringify({ type: "pair", pair: fix[3] }) });
    expect(offsetOf(page)).toBe("+0:06 / 0:06"); // the cursor still followed
    expect(page.els["convo"].scrollTop).toBe(0); // ...and the scroll was not yanked
    expect(page.errors).toEqual([]);
  });

  test("older pairs merged in (history) never move the cursor", () => {
    const { page, ws } = live();
    page.goto("#/session/aaaabbbb/@p3");
    const before = clockOf(page);
    expect(lengthOf(page)).toBe("0:04");
    // A prior run's pair, EARLIER than everything on the tape and its own
    // thread: it lands in the lanes as a ghost, and the axis — the SELECTED
    // thread's own extent (rev 2.2) — does not move for somebody else's
    // work. The moment does not move either.
    const older = msgPair("p0", { reqBody: { messages: [{ role: "user", content: "yesterday" }] } });
    ws.onmessage!({ data: JSON.stringify({ type: "history", pairs: [older] }) });
    expect(clockOf(page)).toBe(before); // the same instant, to the second
    expect(lengthOf(page)).toBe("0:04"); // ...on the same thread
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the live chip and End both snap a reader back to the edge", () => {
    const { page } = live();
    page.goto("#/session/aaaabbbb/@p1");
    expect(offsetOf(page)).toBe("+0:02 / 0:04");
    // the chip's button
    expect((page.els["rp-live"].innerHTML as string).includes("rp-live-btn")).toBe(true);
    page.els["convo"].scrollTop = 0;
    page.fireKey("End");
    expect(offsetOf(page)).toBe("+0:04 / 0:04");
    expect(page.els["rp-live"].innerHTML).toContain("at-edge");
    // a SEEK rebuilds the convo as of the cursor and lands on its bottom
    expect(page.els["convo"].scrollTop).toBe(page.els["convo"].scrollHeight);
    // and back, then the transport button
    page.fireKey("Home");
    expect(offsetOf(page)).toBe("+0:00 / 0:04");
    page.els["rp-end"].onclick!({});
    expect(offsetOf(page)).toBe("+0:04 / 0:04");
    expect(page.errors).toEqual([]);
  });

  test("a reading page has no live chip — a saved trace has no edge to chase", () => {
    const page = bootSnapshotPage(renderSnapshot(fixture()));
    page.goto("#/session/aaaabbbb/@p3");
    expect(page.els["rp-live"].innerHTML).toBe("");
    expect(page.els["rp-exit"].textContent).toBe("Exit replay");
  });
});

describe("the trajectory gutter on the session rail", () => {
  // The rail already drew the agent's path; the gutter gives it magnitude —
  // per step, how full the window was, split cached vs billed fresh.
  const TRAJ: TracePair[] = [
    msgPair("j1", {
      reqBody: { messages: [{ role: "user", content: "start" }] },
      resBody: { usage: { input_tokens: 20000, output_tokens: 40, cache_read_input_tokens: 0 } },
    }),
    msgPair("j2", {
      reqBody: {
        messages: [
          { role: "user", content: "start" },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a".repeat(4000) }] },
        ],
      },
      resBody: { usage: { input_tokens: 500, output_tokens: 40, cache_read_input_tokens: 60000 } },
    }),
  ];

  test("context is stated only for a step whose request reported usage", () => {
    const page = bootSnapshotPage(renderSnapshot(TRAJ));
    page.goto("#/session");
    const rail = page.els["threads"].innerHTML;
    // Exactly one row here HAS provider-reported usage: the assistant turn
    // j2's response produced. The human's "start" row and the history-only
    // assistant turn (a tool_use replayed from j2's request, never a wire
    // request of its own) have nothing to measure, so they claim nothing.
    expect((rail.match(/window: /g) || []).length).toBe(1);
    expect((rail.match(/, unattributed/g) || []).length).toBe(1);
    // and the one real reading is split: 60k of 60.5k came from cache
    expect(rail).toContain("prompt: 60.5k\t99% cached");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("the hover names the denominator instead of implying one", () => {
    const page = bootSnapshotPage(renderSnapshot(TRAJ));
    page.goto("#/session");
    const rail = page.els["threads"].innerHTML;
    // opus 4.6's window is known (1M — the offline fallback follows the
    // docs' 4.6+ rule), so the % is against the window
    expect(rail).toContain("prompt: 60.5k");
    expect(rail).toMatch(/window: \d+%\tof [\d.]+[km]/);
  });
});

describe("context view", () => {
  // The fold takes bytes, not the reading: a superseded body's history is
  // a prefix of the request that superseded it, so pinning a folded step
  // still draws its composition — off the keeper, and it says so.
  test("pinning a folded request derives its composition from the request that kept the history", () => {
    const folded = msgPair("p1", { reqBody: {
      _cctrace_stub: true, kind: "superseded", firstUserText: "hi", historyLen: 1,
      messages: undefined, keptPairId: "p2",
    } });
    const full = msgPair("p2");
    const page = bootSnapshotPage(renderSnapshot([folded, full]));
    page.goto("#/context");
    expect(page.els["context-view"].innerHTML).toContain('class="cx-flame"');
    const input = page.els["cx-step-number"];
    input.value = "1";
    input.onchange!({});
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-flame"');
    expect(cx).not.toContain("Request body folded");
    expect(cx).toContain("The parts are sized by their length and add up to");
    expect(page.errors).toEqual([]);
  });

  test("a folded request no retained request can explain says so, and offers the recorded body", () => {
    const orphan = msgPair("p1", { reqBody: {
      _cctrace_stub: true, kind: "budgeted", firstUserText: "hi", historyLen: 1,
      messages: undefined, keptPairId: "",
    } });
    const full = msgPair("p2");
    const page = bootSnapshotPage(renderSnapshot([orphan, full]));
    page.goto("#/context");
    const input = page.els["cx-step-number"];
    input.value = "1";
    input.onchange!({});
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("Request body folded");
    expect(cx).toContain("composition cannot be derived");
    expect(cx).toContain('id="cx-insp" hidden');
    expect(cx).not.toContain('class="cx-flame"');
    expect(cx).not.toContain('id="cx-insp-body"');
    // A file:// snapshot has no server to fetch the recorded body from.
    expect(cx).not.toContain("data-cxload");
    expect(page.errors).toEqual([]);
  });

  // ...but a live page can go get it. One body at a time (the retention
  // policy in docs/live-resources.md), and the view rebuilds around it.
  test("a live page loads a folded body back from the trace and composes it", async () => {
    const original = msgPair("p1");
    const orphan = msgPair("p1", { reqBody: {
      _cctrace_stub: true, kind: "budgeted", firstUserText: "hi", historyLen: 1,
      messages: undefined, keptPairId: "",
    } });
    const asked: string[] = [];
    const page = bootPage(getLiveHtml({ liveBodies: "folded" }), {
      hash: "#/context",
      fetch: async (url: string) => {
        if (!url.startsWith("/api/pair/")) return new Promise(() => {});
        asked.push(url);
        return { ok: true, json: async () => structuredClone(original) };
      },
    });
    const ws = page.sockets[0]!;
    ws.onmessage!({ data: JSON.stringify({ type: "init", pairs: [orphan, msgPair("p2")] }) });
    const input = page.els["cx-step-number"];
    input.value = "1";
    input.onchange!({});
    expect(page.els["context-view"].innerHTML).toContain('data-cxload="p1"');
    // the delegated listener resolves the click through closest()
    const link: any = { textContent: "", dataset: { cxload: "p1" } };
    link.closest = (sel: string) => (sel === "[data-cxload]" ? link : null);
    for (const fire of [...(page.els["context-view"].listeners.click || [])]) {
      fire({ target: link, preventDefault() {}, stopPropagation() {} });
    }
    await Bun.sleep(20);
    expect(asked).toEqual(["/api/pair/p1"]);
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-flame"');
    expect(cx).not.toContain("cx-unavailable");
    expect(page.errors).toEqual([]);
  });
  const REMINDER = "<system-reminder>Recalled memory: the user prefers tabs.</system-reminder>";
  // A three-step thread: reminder + prompt, then a tool round-trip, then a
  // longer packing — enough surface for composition, events, and the graph.
  const CTX_PAIRS: TracePair[] = [
    msgPair("c1", {
      reqBody: {
        system: [{ type: "text", text: "You are Claude Code." }],
        tools: [{ name: "Bash", description: "run a command", input_schema: { type: "object" } }],
        messages: [{ role: "user", content: [{ type: "text", text: REMINDER }, { type: "text", text: "list the files" }] }],
      },
    }),
    msgPair("c2", {
      reqBody: {
        system: [{ type: "text", text: "You are Claude Code." }],
        tools: [{ name: "Bash", description: "run a command", input_schema: { type: "object" } }],
        messages: [
          { role: "user", content: [{ type: "text", text: REMINDER }, { type: "text", text: "list the files" }] },
          { role: "assistant", content: [{ type: "text", text: "hello" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.ts b.ts" }] },
        ],
      },
      resBody: { content: [{ type: "text", text: "two files" }] },
    }),
  ];

  test("the shell ships: an overview on top, a reconciling margin, one deck", () => {
    const html = renderSnapshot(CTX_PAIRS);
    expect(html).toContain('id="tab-context"');
    expect(html).toContain('id="context-view"');
    // the Trajectory tab folded into this page — it was a reading, not a view
    expect(html).not.toContain('id="tab-trajectory"');
    expect(html).not.toContain('id="trajectory-view"');
    const page = bootSnapshotPage(html);
    page.goto("#/context");
    expect(page.errors).toEqual([]);
    const cx = page.els["context-view"].innerHTML;
    // the overview: the page's time axis, above the two-pane shell
    expect(cx).toContain('id="cx-ov"');
    expect(cx).toContain('id="cx-tracks"');
    expect(cx).toContain('id="cx-brush"');
    expect(cx).toContain('id="cx-ov-scroll"');
    // one band scopes everything under it: thread, request, chart
    const band = cx.slice(cx.indexOf('class="band cx-band"'), cx.indexOf('id="cx-ov"'));
    for (const id of ["cx-thread-jump", "cx-step-number", "cx-overview-toggle", "cx-ov-sel", "cx-summary-toggle"]) expect(band).toContain('id="' + id + '"');
    expect((cx.match(/class="band[ "]/g) || []).length).toBe(1);
    // the shell: a margin that reconciles beside a deck that scrolls
    expect(cx).toContain('class="cx-cols"');
    expect(cx).toContain('id="cx-margin"');
    expect(cx).toContain('class="cx-canvas mode-window"');
    expect(cx).toContain('id="cx-deck"');
    // three readings of ONE selection, window first
    expect(cx).toContain('data-cxmode="window"');
    expect(cx).toContain('data-cxmode="stream"');
    expect(cx).toContain('data-cxmode="events"');
    expect((cx.match(/class="cx-mode active"/g) || []).length).toBe(1);
    // the answer: how full, whose, what is carried for nothing
    expect(cx).toMatch(/class="cx-say-n"><b>[^<]+<\/b> (of \S+ tokens, .* full|tokens)<\/div>/);
    expect(cx).toContain("What you typed is");
    expect(cx).toContain("cx-recon");
    // counts caption the thing they count — never an orphan chips row
    expect(cx).toMatch(/\d+ requests?, \d+ asks?"/);
    // one column per wire request, each addressable by the brush
    expect((cx.match(/data-cxbar=/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(cx).toContain('data-cxc="0"');
    for (const label of ["system prompt", "tool schemas", "prompts", "injected context", "replies", "tool results"]) {
      expect(cx).toContain(label);
    }
    expect(cx).toContain('data-cxnode="c:toolResult"');
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the granularity, zoom and brush controls all live on the overview", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('data-cxgran="step"');
    expect(cx).toContain('data-cxgran="turn"');
    expect(cx).toContain('data-cxzoomb="in"');
    expect(cx).toContain('data-cxzoomb="out"');
    expect(cx).toContain('data-cxzoomb="fit"');
    // no range brushed yet: no brush window, no caption — never a fake selection
    expect(cx).toContain('id="cx-brush"></div>');
    expect(cx).not.toContain("esc clears<");
    expect(cx).not.toContain("cx-brush-win");
    // the gutter names each track and states its own top of scale
    expect(cx).toContain('class="cx-ov-gn">ctx<');
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the stream deck is the old Trajectory tab, scoped to this page", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context/=stream");
    expect(page.errors).toEqual([]);
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-canvas mode-stream"');
    // the record stream: rows with kind badges; the inspector beside them
    // stays closed until a pick (no default record is opened)
    expect(cx).toContain('class="tj-list"');
    expect(cx).toContain('<aside class="cx-insp" id="cx-insp" hidden></aside>');
    expect(cx).not.toContain("tj-detail");
    expect(cx).toContain('class="tj-badge"');
    const kinds = [...cx.matchAll(/class="tj-badge"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(kinds).toContain("user");
    expect(kinds).toContain("context"); // the reminder is the harness's, not the human's
    expect(kinds).toContain("tool");
    // archify's MAP/READ/FULL, and the kind filter
    expect(cx).toContain('data-tjlvl="map"');
    expect(cx).toContain('data-tjlvl="read"');
    expect(cx).toContain('data-tjlvl="full"');
    expect(cx).toContain('data-tjkind="context"');
    // ...but no second head: the page head and the margin already say it
    expect(cx).not.toContain("tj-head");
    expect(cx).not.toContain("tj-counts");
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the inspector: one right panel beside the deck, a vertical facet rail, opened by a pick", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    expect(page.errors).toEqual([]);
    // closed until something is picked: evidence never opens by itself
    expect(page.els["context-view"].innerHTML).toContain('<aside class="cx-insp" id="cx-insp" hidden></aside>');
    expect(page.els["context-view"].innerHTML).toContain('id="cx-deck-main"');
    pickNode(page, "c:toolResult");
    expect(page.els["cx-insp"].hidden).toBe(false);
    const cx = page.els["cx-insp"].innerHTML;
    // the head names the pick and carries the close; the rail lists the
    // facets the wire can answer, content first and active
    expect(cx).toContain('class="cx-insp-h"');
    expect(cx).toContain('data-cxinsp="close"');
    expect(cx).toContain('class="cx-insp-rail"');
    expect(cx).toContain('class="btn cx-facet active" aria-pressed="true" data-cxfacet="content"');
    expect(cx).toContain('id="cx-insp-body"');
    // the under-graph pane is gone: the pick opens beside the graph
    expect(cx).not.toContain('id="cx-pane"');
    expect(cx).not.toContain("cx-pane-h");
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the events deck: every row is a pick, the inspector waits for one", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context/=events");
    expect(page.errors).toEqual([]);
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-canvas mode-events"');
    expect(cx).toContain('<aside class="cx-insp" id="cx-insp" hidden></aside>');
    const rows = (cx.match(/class="cx-ev"/g) || []).length;
    expect((cx.match(/data-cxev="/g) || []).length).toBe(rows);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a stream search that matches nothing says so instead of throwing", () => {
    // 0.45.0 review: the empty branch referenced an undeclared name, so one
    // unmatched keystroke froze the deck on the previous render.
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context/=stream");
    const search = page.els["tj-search"];
    search.value = "zzz-nothing-in-this-stream";
    // One dispatch: the stub reuses the element by id, so every repaint
    // re-registers the listener and a loop over the live list never ends.
    const onInput = (search.listeners.input || [])[0];
    expect(onInput).toBeDefined();
    onInput!({} as any);
    expect(page.errors).toEqual([]);
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("no records match this filter");
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("the old #/trajectory route lands on the stream deck and rewrites itself", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/trajectory");
    expect(page.errors).toEqual([]);
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-canvas mode-stream"');
    expect(cx).toContain('class="tj-list"');
  });

  test("Where the time went is a margin block, and a track on the overview", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("Where the time went");
    expect(cx).toContain('class="cx-time"'); // the second overview track
    expect(cx).toContain('class="cx-ov-gn">time<');
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("the six numbers are rendered ONCE as a list: no legend, no detail strip", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    // the old page rendered the categories three times (legend, detail
    // strip, icicle row 1). The ledger is the one LIST; the icicle is a
    // chart, not a list. Both dead classes must stay dead.
    expect(cx).not.toContain("cx-leg-row");
    expect(cx).not.toContain('id="cx-detail"');
    // and the graph sheds the step facts the margin already states
    expect((cx.match(/class="cx-dhead"/g) || []).length).toBe(1);
  });

  test("an injected reminder shows as an inject event and in the graph's inject items", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context/=events");
    const cx = page.els["context-view"].innerHTML;
    // the event row names the reminder's opening words
    expect(cx).toContain("Recalled memory");
    // provider-anchored actuals sit next to the estimate
    expect(cx).toMatch(/data-tip="[\d.]+\t[\d.]+k?\n/); // address, then the billed prompt
    expect(cx).toContain("≈"); // ≈ estimates
  });

  test("a compaction-scale drop wears the scissors mark and logs the reclaim", () => {
    const long: { role: string; content: unknown }[] = [];
    for (let i = 0; i < 12; i++) {
      long.push({ role: "user", content: "prompt " + i });
      long.push({ role: "assistant", content: [{ type: "text", text: "reply " + i }] });
    }
    const before = msgPair("d1", {
      reqBody: { messages: long },
      resBody: { usage: { input_tokens: 5000, output_tokens: 10 } },
    });
    const after = msgPair("d2", {
      reqBody: { messages: [{ role: "user", content: "This session is being continued from a previous conversation. Summary." }] },
      resBody: { usage: { input_tokens: 300, output_tokens: 10 } },
    });
    const page = bootSnapshotPage(renderSnapshot([before, after]));
    page.goto("#/context/=events");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("cx-mark"); // ✂ above the post-compact bar
    expect(cx).toContain("cx-colw cut"); // ...and the axis-break rule down the bar
    expect(cx).toContain("context rewritten"); // rewrite-mode label via the session layer
    // the count captions the section it belongs to, not an orphan chip row
    expect(cx).toContain("1 compaction");
    expect(cx).toContain("reclaimed");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a model switch between steps is an event with both ids", () => {
    const p1 = msgPair("m1");
    const p2 = msgPair("m2", {
      reqBody: {
        model: "claude-fable-5",
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "more" },
        ],
      },
      resBody: { model: "claude-fable-5" },
    });
    const page = bootSnapshotPage(renderSnapshot([p1, p2]));
    page.goto("#/context/=events");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("opus-4-6 → fable-5");
  });

  test("the graph is an icicle: tool results grouped by tool, schemas by server", () => {
    const p = msgPair("g1", {
      reqBody: {
        tools: [
          { name: "Bash", description: "run", input_schema: { type: "object" } },
          { name: "mcp__docs__search", description: "search", input_schema: { type: "object" } },
          { name: "mcp__docs__fetch", description: "fetch", input_schema: { type: "object" } },
        ],
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "pwd" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "b".repeat(3000) }] },
        ],
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    // the graph is an icicle: rows of positioned nodes, width = tokens
    expect(cx).toContain('class="cx-frow"');
    expect(cx).toMatch(/class="cx-fn[^"]*" style="left:[\d.]+%;width:[\d.]+%/);
    // one node for both Bash results, one for the MCP server's schemas
    expect(cx).toContain('data-cxnode="g:toolResult/t:Bash"');
    expect(cx).toContain('data-cxnode="g:tools/mcp:docs"');
    expect(cx).toContain("mcp · docs");
    // row 1 is the composition bar's six, in CTX_CATS order
    // Row 1 of the flame is the six in CTX_CATS order — scoped to the
    // flame, because the list under it has the same node keys.
    const flame = cx.slice(cx.indexOf('class="cx-flame"'), cx.indexOf('class="cx-node-list"'));
    const cats = [...flame.matchAll(/data-cxnode="c:(\w+)"/g)].map(m => m[1]);
    expect(cats).toEqual(["tools", "user", "assistant", "toolResult"]); // no system block in this fixture
    // the list under the chart is its legend: the same nodes with their
    // shares, and there is one such list, not two
    const list = cx.slice(cx.indexOf('class="cx-node-list"'));
    expect([...list.matchAll(/data-cxnode="c:(\w+)"/g)].map(m => m[1]).sort()).toEqual([...cats].sort());
    expect(cx.slice(cx.indexOf('id="cx-margin"'), cx.indexOf('class="cx-canvas'))).not.toContain('data-cxnode="c:');
    // a container node zooms, a leaf opens
    expect(cx).toContain('data-cxkids="1"');
    expect(cx).toContain('data-cxkids="0"');
    // and it opens on the answer: the heaviest group is selected
    expect(cx).toMatch(/class="cx-fn sel"[^>]*data-cxnode="g:toolResult\/t:Bash"/);
    // labelled nodes are keyboard-reachable; slivers are reached by zoom
    expect(cx).toMatch(/data-cxnode="c:toolResult"[^>]*tabindex="0"/);
    // the size/order lens is offered, size by default
    expect(cx).toContain('data-cxsort="size"');
    expect(cx).toContain('data-cxsort="order"');
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a multi-session trace gets the thread picker; a single-thread one does not", () => {
    const one = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    one.goto("#/context");
    expect(one.els["context-view"].innerHTML).not.toContain(">Threads<");

    // two sessions on the wire (a /clear rotates the sid) — the picker is
    // both the switcher and the cross-session comparison
    const other = msgPair("s9", {
      reqBody: {
        metadata: { user_id: "ccccdddd-1111-2222-3333-444455556666" },
        messages: [{ role: "user", content: "a second session" }],
      },
      resBody: { usage: { input_tokens: 400, output_tokens: 20, cache_read_input_tokens: 9000 } },
    });
    const page = bootSnapshotPage(renderSnapshot([...CTX_PAIRS, other]));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain(">Threads<");
    expect(cx).toContain("2 sessions");
    // each thread is a row linking to its own context route
    expect((cx.match(/class="cx-th[ "]/g) || []).length).toBe(2);
    expect(cx).toContain('href="#/context/');
    expect(cx).toContain("cx-th-fill");
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("at the root the graph carries no breadcrumb — row 0 already names it", () => {
    // (the zoomed state's layout is covered in tests/context.test.ts, which
    // drives ctxFlameLayout directly; this stub renders markup, not clicks)
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).not.toContain("cx-crumbs");
    expect(cx).toContain('data-cxnode="root"');
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a recurring injector rolls up instead of burying the one-off events", () => {
    // the per-step token-budget banner fires on EVERY step; 6 of them must
    // not push the one compaction/model event off the top of the list
    const msgs: { role: string; content: unknown }[] = [{ role: "user", content: "the ask" }];
    const pairsOut = [];
    for (let i = 0; i < 6; i++) {
      msgs.push({ role: "assistant", content: [{ type: "text", text: "step " + i }] });
      msgs.push({ role: "user", content: [{ type: "text", text: "<total_tokens>" + (14900000 - i * 1000) + " tokens left</total_tokens>\n\nProactive output style is active." }] });
      pairsOut.push(msgPair("e" + i, { reqBody: { messages: msgs.slice() } }));
    }
    const page = bootSnapshotPage(renderSnapshot(pairsOut));
    page.goto("#/context/=events");
    const cx = page.els["context-view"].innerHTML;
    // the chips still count every raw event...
    expect(cx).toContain('inject <span class="n">6</span>');
    // ...but the list shows one rolled row for the run
    expect(cx).toContain("token budget");
    expect((cx.match(/class="cx-ev"/g) || []).length).toBe(1);
    expect(cx).toContain('class="cx-ev-n">×6<');
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("a step links back to its place in the session, by address", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    const link = /<a href="(#\/session\/[^"]+\/~(1\.\d+))"[^>]*>Read \2<\/a>/.exec(cx);
    expect(link).not.toBeNull();
    // the link lands: same thread, that step selected
    page.goto(link![1]!);
    page.goto("#/session");
    expect(page.els["convo"].innerHTML).toMatch(/class="turn turn-assistant[^"]* picked"/);
    expect(page.errors).toEqual([]);
    expect(fragmentErrors(page)).toEqual([]);
  });

  // A warm step, then one that re-bought the whole prefix: the shape every
  // cost surface below reads (docs/design/cost.md).
  const COST_PAIRS: TracePair[] = [
    msgPair("k1", {
      reqBody: { messages: [{ role: "user", content: "start" }] },
      resBody: {
        usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100000, cache_creation_input_tokens: 500 },
      },
    }),
    msgPair("k2", {
      reqBody: {
        messages: [
          { role: "user", content: "start" },
          { role: "assistant", content: "hello" },
          { role: "user", content: "carry on" },
        ],
      },
      resBody: {
        usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 },
      },
    }),
  ];

  test("the overview grows a cost track when the catalog priced the thread", () => {
    const page = bootSnapshotPage(renderSnapshot(COST_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-cost"');
    expect(cx).toContain('class="cx-ov-gn">cost<');
    // one column per step, addressable by the same brush as the other tracks
    expect((cx.match(/class="cx-cw[ "]/g) || []).length).toBe(2);
    expect(cx).toMatch(/data-tip="[\d.]+\t≈\$/); // every dollar wears the sign of an estimate
    // the bump wears a mark, the way a compaction wears ✂
    expect(cx).toContain('class="cx-cmark"');
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("an unpriced model draws no cost track and no cost block — never $0", () => {
    const p = msgPair("z1", {
      reqBody: { model: "some-unknown-model" },
      resBody: { model: "some-unknown-model" },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).not.toContain('class="cx-cost"');
    expect(cx).not.toContain('class="cx-ov-gn">cost<');
    expect(cx).not.toContain("where the money went");
    expect(page.errors).toEqual([]);
  });

  test("the margin's money block names all four billed components", () => {
    const page = bootSnapshotPage(renderSnapshot(COST_PAIRS));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("Where the money went");
    for (const part of ["cache read", "cache write", "input", "output"]) {
      expect(cx).toContain("</i>" + part + " ≈$");
    }
    // the bumps line is a control into the events deck
    expect(cx).toContain("data-cxbumps");
    expect(cx).toContain("over warm");
    // and the pinned step states its own bill once, with the cache share
    expect(cx).toMatch(/≈\$[\d.]+ this step/);
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a cost bump is an event row: the cause in words, the delta in dollars", () => {
    const page = bootSnapshotPage(renderSnapshot(COST_PAIRS));
    page.goto("#/context/=events");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain('class="cx-ev-kind">cost<');
    expect(cx).toContain("prefix changed");
    expect(cx).toMatch(/class="cx-delta plus">≈\+\$[\d.]+</);
    // the chip counts it beside the other kinds
    expect(cx).toContain('data-evf="cost"');
    expect(cx).toMatch(/over warm: ≈\$[\d.]+\npaid again: [\d.]+k tokens/);
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("quota renders from a usage poll, and not at all without one", () => {
    const poll = {
      id: "q1",
      request: { timestamp: 1500, method: "GET", url: "https://api.anthropic.com/api/oauth/usage", headers: {} },
      response: {
        timestamp: 1501,
        status: 200,
        headers: {},
        body: {
          five_hour: { utilization: 37, resets_at: "2026-08-19T10:59:59Z" },
          seven_day: { utilization: 47, resets_at: "2026-08-19T15:59:59Z" },
        },
      },
      duration: 100,
      loggedAt: "x",
    } as unknown as TracePair;
    const page = bootSnapshotPage(renderSnapshot([...COST_PAIRS, poll]));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain(">Quota<");
    expect(cx).toContain('class="cx-qlabel">5h<');
    expect(cx).toContain('class="cx-qn">37%<');
    expect(cx).toContain("resets ");
    expect(cx).toContain("as polled by the client at");
    expect(fragmentErrors(page)).toEqual([]);

    const bare = bootSnapshotPage(renderSnapshot(COST_PAIRS));
    bare.goto("#/context");
    expect(bare.els["context-view"].innerHTML).not.toContain(">Quota<");
  });

  test("a session-id-prefix context route resolves like the sessions view", () => {
    const page = bootSnapshotPage(renderSnapshot(CTX_PAIRS));
    page.goto("#/context/aaaabbbb");
    expect(page.errors).toEqual([]);
    expect(page.els["context-view"].innerHTML).toContain("full</div>");
  });
});

describe("multi-modal: wire image attachments", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  test("an Anthropic base64 image renders as a real thumbnail in every surface", () => {
    const p = msgPair("i1", {
      reqBody: {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is in this screenshot?" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
            ],
          },
        ],
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/p/i1");
    expect(page.els["detail"].innerHTML).toContain('img class="msg-img"');
    expect(page.els["detail"].innerHTML).toContain("data:image/png;base64,");
    page.goto("#/session");
    expect(page.els["convo"].innerHTML).toContain('img class="msg-img"');
    expect(fragmentErrors(page)).toEqual([]);
    expect(page.errors).toEqual([]);
  });

  test("hostile media types and payloads degrade to a note, never markup", () => {
    const p = msgPair("i2", {
      reqBody: {
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", media_type: 'image/svg"><script>alert(1)</script>', data: PNG } },
              { type: "image", source: { type: "base64", media_type: "image/png", data: '"><img onerror=alert(1) src=x>' } },
            ],
          },
        ],
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/p/i2");
    const html = page.els["detail"].innerHTML;
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("onerror=alert");
    expect(fragmentErrors(page)).toEqual([]);
  });

  test("a remote image URL is named, never fetched", () => {
    const p = msgPair("i3", {
      reqBody: {
        messages: [
          { role: "user", content: [{ type: "image", source: { url: "https://evil.example/x.png" } }] },
        ],
      },
    });
    const page = bootSnapshotPage(renderSnapshot([p]));
    page.goto("#/p/i3");
    const html = page.els["detail"].innerHTML;
    expect(html).toContain("not fetched");
    expect(html).not.toContain('src="https://evil.example');
  });

  test("a step's bar tip carries its cache story", () => {
    const page = bootSnapshotPage(renderSnapshot([
      msgPair("h1", { resBody: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90 } } }),
    ]));
    page.goto("#/context");
    const cx = page.els["context-view"].innerHTML;
    expect(cx).toContain("cached: 90%");
  });
});
