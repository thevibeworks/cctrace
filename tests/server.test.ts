import { describe, test, expect, afterAll } from "bun:test";
import { createServer } from "../src/server";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { startArchive, cancelArchive, currentArchiveJob, resetArchiveJob, storeDirArg } from "../src/maintenance";
import type { TracePair } from "../src/types";

// The live server's ingestion surface. Regression territory (containers
// sharing $HOME + forwarded localhost ports, see instances.ts): the page
// must never bake an absolute ws URL — a forwarded port number means a
// different server on the host than in the namespace that bound it — and
// /api/pair must reject injection that can't prove it's this run's capture.

const pair = (id: string): TracePair => ({
  id,
  request: { timestamp: 1, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: {} },
  response: { timestamp: 2, status: 200, headers: {} },
  duration: 1,
  loggedAt: "2026-01-01T00:00:00.000Z",
});

// One server for the file: server.ts holds pairs at module level.
const INSTANCE_ID = "test-instance-0000";
const purgeCalls: TracePair[][] = [];
const server = createServer({
  port: 0, logDir: ".cctrace-test-none", noHistory: true, instanceId: INSTANCE_ID,
  onPurge: (removed) => { purgeCalls.push(removed); return { files: ["trace-x.jsonl"], skippedFiles: [] }; },
});
const base = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop());

describe("live server ingestion", () => {
  // 0.39.0: the root is a bookmark/hostname entry point (cctrace.localhost),
  // so it hands over the all-runs dashboard; the live trace moved to /trace.
  test("/ and /index.html redirect to /dashboard on the host the request arrived at", async () => {
    for (const path of ["/", "/index.html"]) {
      const res = await fetch(`${base}${path}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      // Built from req.url, never a hardcoded localhost: behind a container
      // or host port forward the bound host:port is not the browser's.
      expect(res.headers.get("location")).toBe(`${base}/dashboard`);
    }
  });

  test("/trace serves the live page; unknown paths still 404", async () => {
    const res = await fetch(`${base}/trace`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).toContain('id="inst"');
    expect(html).toContain("const IS_SNAPSHOT");
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  // The statusline-affordable session link. Without a registry there is only
  // this run to look in, so it goes to the hash route and the page says
  // whether the session is there (whereis.test.ts has the rest).
  test("/s and /s/<sid-prefix> redirect to the sessions hash route", async () => {
    const cases: Array<[string, string]> = [
      ["/s", `${base}/trace#/session`],
      ["/s/", `${base}/trace#/session`],
      ["/s/c3a6e0f3", `${base}/trace#/session/c3a6e0f3`],
      ["/s/c3a6e0f3/agent-1", `${base}/trace#/session/c3a6e0f3/agent-1`],
    ];
    for (const [path, location] of cases) {
      const res = await fetch(`${base}${path}`, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(location);
    }
    // /self-alikes must not be swallowed by the jump route.
    expect((await fetch(`${base}/sx`)).status).toBe(404);
  });

  test("the page wires its WebSocket origin-relative — no baked port", async () => {
    const html = await (await fetch(`${base}/trace`)).text();
    expect(html).toContain("location.host");
    expect(html).not.toContain("ws://localhost:");
  });

  test("/api/pair rejects a post without this run's instance id", async () => {
    const res = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(pair("intruder")),
    });
    expect(res.status).toBe(403);
    const listed = (await (await fetch(`${base}/api/pairs`)).json()) as TracePair[];
    expect(listed.some((p) => p.id === "intruder")).toBe(false);
  });

  test("/api/pair accepts the authenticated child-process post (legacy node mode)", async () => {
    const res = await fetch(`${base}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-cctrace-instance": INSTANCE_ID },
      body: JSON.stringify(pair("child-post")),
    });
    expect(res.status).toBe(200);
    const listed = (await (await fetch(`${base}/api/pairs`)).json()) as TracePair[];
    expect(listed.some((p) => p.id === "child-post")).toBe(true);
  });

  test("in-process ingest lands without any HTTP hop", async () => {
    server.ingest(pair("in-process"));
    const listed = (await (await fetch(`${base}/api/pairs`)).json()) as TracePair[];
    expect(listed.some((p) => p.id === "in-process")).toBe(true);
  });

  test("/api/purge removes named pairs from memory and hands them to onPurge", async () => {
    server.ingest(pair("purge-me"));
    server.ingest(pair("keep-me"));
    const res = await fetch(`${base}/api/purge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["purge-me", "not-here"] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { removed: number; files: string[] };
    expect(body.removed).toBe(1);
    expect(body.files).toEqual(["trace-x.jsonl"]);
    expect(purgeCalls.length).toBe(1);
    expect(purgeCalls[0]!.map((p) => p.id)).toEqual(["purge-me"]);
    const listed = (await (await fetch(`${base}/api/pairs`)).json()) as TracePair[];
    expect(listed.some((p) => p.id === "purge-me")).toBe(false);
    expect(listed.some((p) => p.id === "keep-me")).toBe(true);
  });

  test("/api/purge rejects an empty or malformed id list", async () => {
    for (const body of [JSON.stringify({}), JSON.stringify({ ids: [] }), JSON.stringify({ ids: [42] }), "not json"]) {
      const res = await fetch(`${base}/api/purge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe("slice export", () => {
  const mk = (id: string, ts: number): TracePair => {
    const p = pair(id);
    p.request.timestamp = ts;
    return p;
  };

  test("/api/slice.html returns a downloadable snapshot holding exactly the window", async () => {
    for (const p of [mk("sl-a", 5000), mk("sl-b", 6000), mk("sl-c", 7000)]) {
      await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-cctrace-instance": INSTANCE_ID },
        body: JSON.stringify(p),
      });
    }
    const res = await fetch(`${base}/api/slice.html?from=sl-a&to=sl-b`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    const html = await res.text();
    expect(html).toContain("sl-a");
    expect(html).toContain("sl-b");
    expect(html).not.toContain("sl-c");
  });

  test("unknown slice pair ids 404 instead of exporting the wrong window", async () => {
    expect((await fetch(`${base}/api/slice.html?from=sl-a&to=nope`)).status).toBe(404);
  });
});

describe("web actions exports", () => {
  test("/api/snapshot.html downloads the whole page; /api/spec.json is the redacted catalog", async () => {
    const snap = await fetch(`${base}/api/snapshot.html`);
    expect(snap.status).toBe(200);
    expect(snap.headers.get("content-disposition")).toContain("attachment");
    expect(await snap.text()).toContain("__PAIRS__");
    const spec = await fetch(`${base}/api/spec.json`);
    expect(spec.status).toBe(200);
    const cat = await spec.json() as any;
    expect(cat.format).toContain("cctrace-wire-catalog");
    expect(JSON.stringify(cat)).not.toContain("Bearer");
    const md = await fetch(`${base}/api/spec.md`);
    expect((await md.text())).toContain("#");
  });
});

describe("session dump", () => {
  const SID = "dddd4444-eeee-ffff-0000-111122223333";
  const msg = (id: string, ts: number): TracePair => ({
    id,
    request: {
      timestamp: ts, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {},
      body: {
        model: "claude-opus-4-6",
        metadata: { user_id: JSON.stringify({ session_id: SID }) },
        messages: [{ role: "user", content: "dump me " + id }],
      },
    },
    response: {
      timestamp: ts + 1, status: 200, headers: {},
      body: { model: "claude-opus-4-6", content: [{ type: "text", text: "reply " + id }], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" },
    },
    duration: 1000,
    loggedAt: "2026-01-01T00:00:00.000Z",
  });

  test("/api/session.jsonl returns the session's pairs, stripped of viewer markers", async () => {
    server.ingest(msg("dump1", 100));
    const withPrior = msg("dump2", 200) as TracePair & { prior?: string };
    withPrior.prior = "trace-old.jsonl";
    server.ingest(withPrior);
    const res = await fetch(`${base}/api/session.jsonl?sid=${SID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`session-${SID.slice(0, 8)}.jsonl`);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((p) => p.id)).toEqual(["dump1", "dump2"]);
    expect(lines[1].prior).toBeUndefined();
  });

  test("/api/session.md renders the transcript", async () => {
    const res = await fetch(`${base}/api/session.md?sid=${SID}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`session-${SID.slice(0, 8)}.md`);
    const md = await res.text();
    expect(md).toContain("# session " + SID);
    expect(md).toContain("> dump me dump2");
    expect(md).toContain("reply dump2");
  });

  test("sid is required and must be known", async () => {
    expect((await fetch(`${base}/api/session.jsonl`)).status).toBe(400);
    expect((await fetch(`${base}/api/session.jsonl?sid=nope`)).status).toBe(404);
  });
});

// Live state (docs/design/replay-stage.md): a forwarded model call reaches
// the page as a `start` before its response exists, and stays in `init` until
// the pair with that id lands — a page that connects mid-request must still
// know the model is thinking.
describe("live start events", () => {
  type Msg = { type: string; [k: string]: any };
  const sockets: WebSocket[] = [];
  afterAll(() => { for (const ws of sockets) try { ws.close(); } catch {} });

  function connectWs(): Promise<{ wait: (pred: (m: Msg) => boolean) => Promise<Msg> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      sockets.push(ws);
      const msgs: Msg[] = [];
      const waiters: Array<{ pred: (m: Msg) => boolean; ok: (m: Msg) => void }> = [];
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as Msg;
        msgs.push(m);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i]!.pred(m)) waiters.splice(i, 1)[0]!.ok(m);
        }
      };
      ws.onerror = () => reject(new Error("ws error"));
      ws.onopen = () => resolve({
        wait: (pred) => new Promise<Msg>((ok, fail) => {
          const seen = msgs.find(pred);
          if (seen) return ok(seen);
          const t = setTimeout(() => fail(new Error("timed out waiting for a message")), 2000);
          waiters.push({ pred, ok: (m) => { clearTimeout(t); ok(m); } });
        }),
      });
    });
  }

  const START = {
    id: "start-pair-1",
    url: "https://api.anthropic.com/v1/messages",
    method: "POST",
    ts: 1755000000,
    client: "claude",
  };

  test("a start broadcasts to connected pages and rides the next init", async () => {
    const a = await connectWs();
    await a.wait((m) => m.type === "init");
    server.ingestStart(START);
    const got = await a.wait((m) => m.type === "start");
    expect(got.start).toEqual(START);

    // A page opening mid-request learns about it from init.
    const b = await connectWs();
    const init = await b.wait((m) => m.type === "init");
    expect(init.starts.map((s: any) => s.id)).toContain(START.id);
    expect(init.starts.find((s: any) => s.id === START.id)).toEqual(START);
  });

  test("the pair retires the start — later inits carry none", async () => {
    server.ingest(pair(START.id));
    const c = await connectWs();
    const init = await c.wait((m) => m.type === "init");
    expect(init.starts).toEqual([]);
    // And a late duplicate of an already-answered request stays retired.
    server.ingestStart(START);
    const d = await connectWs();
    expect((await d.wait((m) => m.type === "init")).starts).toEqual([]);
  });
});

describe("dashboard", () => {
  test("/dashboard serves the central page; /api/runs lists tombstones with traceExists", async () => {
    const html = await (await fetch(`${base}/dashboard`)).text();
    expect(html).toContain("dashboard");
    expect(html).toContain("/api/runs");
    // this file's shared server has no dataDir: runs list is empty
    expect(await (await fetch(`${base}/api/runs`)).json()).toEqual([]);

    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-dash-"));
    mkdirSync(join(dataDir, "instances"), { recursive: true });
    writeFileSync(join(dataDir, "instances", "t1.json"), JSON.stringify({
      id: "t1", pid: 1, port: 9999, project: "proj", projectPath: "/x/proj",
      logFile: join(dataDir, "trace-x.jsonl"), mode: "mitm",
      startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
      client: "codex", firstPrompt: "hello world",
    }));
    const s2 = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      const runs = (await (await fetch(`http://127.0.0.1:${s2.port}/api/runs`)).json()) as any[];
      expect(runs.length).toBe(1);
      expect(runs[0].client).toBe("codex");
      expect(runs[0].traceExists).toBe(false); // nothing carries the trace yet
      writeFileSync(join(dataDir, "trace-x.jsonl"), "");
      const runs2 = (await (await fetch(`http://127.0.0.1:${s2.port}/api/runs`)).json()) as any[];
      expect(runs2[0].traceExists).toBe(true);
      expect(runs2[0].traceBytes).toBe(0);
      expect(runs2[0].traceCarrier).toBeUndefined(); // the logFile itself
    } finally {
      s2.stop();
    }
  });

  // Regression (0.39.1): compress renames the trace and a later run's
  // auto-merge absorbs it into session-<sid8>.jsonl — the tombstone's
  // logFile no longer stats, but the run is still viewable HERE. The old
  // single-stat check greyed these out as "trace not on this host".
  test("/api/runs resolves compressed and session-merged carriers", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-carrier-"));
    mkdirSync(join(dataDir, "instances"), { recursive: true });
    const sid = "aabbccdd-0000-1111-2222-333344445555";
    writeFileSync(join(dataDir, "instances", "c1.json"), JSON.stringify({
      id: "c1", pid: 1, port: 9999, project: "p", projectPath: "/x/p",
      logFile: join(dataDir, "trace-c1.jsonl"), mode: "mitm",
      startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
    }));
    writeFileSync(join(dataDir, "instances", "c2.json"), JSON.stringify({
      id: "c2", pid: 1, port: 9999, project: "p", projectPath: "/x/p",
      logFile: join(dataDir, "trace-c2.jsonl"), mode: "mitm", sessionId: sid,
      startedAt: "2026-08-02T00:00:00.000Z", endedAt: "2026-08-02T01:00:00.000Z",
    }));
    // c1's trace was compressed; c2's was merged into the session file.
    writeFileSync(join(dataDir, "trace-c1.jsonl.zst"), "z");
    writeFileSync(join(dataDir, `session-${sid.slice(0, 8)}.jsonl`), "s");
    const s = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      const runs = (await (await fetch(`http://127.0.0.1:${s.port}/api/runs`)).json()) as any[];
      const byId = Object.fromEntries(runs.map((r) => [r.id, r]));
      expect(byId.c1.traceExists).toBe(true);
      expect(byId.c1.traceCarrier).toBe(join(dataDir, "trace-c1.jsonl.zst"));
      expect(byId.c2.traceExists).toBe(true);
      expect(byId.c2.traceCarrier).toBe(join(dataDir, `session-${sid.slice(0, 8)}.jsonl`));
    } finally {
      s.stop();
    }
  });

  // Sibling links must name the trace view: the root would redirect the
  // click straight back to a dashboard (this one, or the sibling's).
  test("live-instance rows link to the sibling's /trace, not its root", async () => {
    const html = await (await fetch(`${base}/dashboard`)).text();
    expect(html).toContain("Number(i.port) + '/trace'");
  });

  // The runs page's own script, run for real: a tombstone and a viewer of the
  // same trace, a live run, and the grammar every row follows.
  async function runsPage(runs: any[], live: any[], self: any = {}, opts: { order?: string; hash?: string } = {}) {
    const html = await (await fetch(`${base}/dashboard`)).text();
    const script = html.slice(html.lastIndexOf("<script>\n") + 9, html.lastIndexOf("</script>"));
    const node = (tag: string): any => {
      const el: any = {
        tag, className: "", kids: [] as any[], dataset: {}, style: {}, attributes: {}, hidden: false, _text: "",
        classList: { add() {}, remove() {}, toggle() { return false; } },
        appendChild(c: any) { el.kids.push(typeof c === "string" ? { _text: c, kids: [] } : c); return c; },
        setAttribute(k: string, v: string) { el.attributes[k] = v; },
        removeAttribute() {}, focus() {},
        querySelectorAll: () => [], querySelector: () => null,
        get textContent() { return el._text + el.kids.map((k: any) => k.textContent ?? k._text ?? "").join(""); },
        set textContent(v: string) { el._text = String(v); el.kids.length = 0; },
        set innerHTML(v: string) { el._html = v; },
      };
      return el;
    };
    const els: Record<string, any> = {};
    const doc = {
      getElementById: (id: string) => (els[id] ||= node("#" + id)),
      createElement: node, createTextNode: (t: string) => ({ _text: t, textContent: t, kids: [] }),
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      documentElement: node("html"), title: "",
    };
    const answers: Record<string, unknown> = { "/api/runs": runs, "/api/instances": live, "/api/self": self, "/api/store": null };
    const fakeFetch = async (u: string) => ({ ok: true, json: async () => structuredClone(answers[u]) });
    const urls: string[] = [];
    new Function("window", "document", "localStorage", "location", "fetch", "setInterval", "setTimeout", "history", script)(
      { addEventListener() {} }, doc, { getItem: (k: string) => (k === "cctrace-dash-order" ? opts.order ?? null : null), setItem() {} },
      { hash: opts.hash ?? "", hostname: "h.example", pathname: "/dashboard" }, fakeFetch, () => 0, () => 0, { replaceState: (_: unknown, __: string, u: string) => urls.push(u) });
    await Bun.sleep(5);
    const rows = els.runs.kids.filter((r: any) => /^run\b/.test(r.className) && !/run-head/.test(r.className));
    const cell = (r: any, cls: string) => r.kids.find((k: any) => k.className.split(" ").includes(cls))?.textContent;
    const chips = () => Object.fromEntries(els.places.kids.map((c: any) => [c.textContent.trim().replace(/ [\d,]+$/, ""), c]));
    return { els, rows, cell, urls, chips, heads: els.runs.kids.filter((r: any) => r.className === "ghead").map((r: any) => r.kids[0].textContent) };
  }
  const past = (over: any) => ({ project: "p", projectPath: "/x/p", client: "claude", mode: "mitm", traceExists: true,
    startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:30:00.000Z", ...over });

  test("a run's title is what it was about: session title, else first prompt, never the client or a hash", async () => {
    const { rows, cell } = await runsPage([
      past({ id: "a", title: "fold the harness notes", firstPrompt: "please fix", endedAt: "2026-08-03T01:30:00.000Z" }),
      past({ id: "b", firstPrompt: "<session> why is it\nslow </session> Write the title in", endedAt: "2026-08-02T01:30:00.000Z" }),
      past({ id: "c", logFile: "/t/trace-9.jsonl", sessionId: "aabbccdd-1", client: "codex" }),
    ], []);
    expect(rows.map((r: any) => cell(r, "r-title"))).toEqual(["fold the harness notes", "why is it slow", "trace-9.jsonl"]);
    for (const r of rows) expect(r.textContent).not.toMatch(/Claude|Codex|aabbccdd/);
    // the client is a glyph that says its name on hover
    expect(rows[2].kids[0].title).toBe("Codex");
    expect(cell(rows[1], "r-ran")).toMatch(/^\d+h \d+m$|^1d/);
  });

  test("by workspace: live runs come first, groups included, and a viewer is named by the run it shows", async () => {
    const { rows, cell, heads, els } = await runsPage([
      past({ id: "new", projectPath: "/x/busy", firstPrompt: "newest finished", endedAt: "2026-08-09T01:30:00.000Z" }),
      past({ id: "old", projectPath: "/x/quiet", firstPrompt: "the traced run", logFile: "/t/trace-1.jsonl", traceCarrier: "/t/trace-1.jsonl.zst" }),
    ], [
      { id: "v", port: 8723, mode: "view", projectPath: "/x/quiet", logFile: "/t/trace-1.jsonl.zst", startedAt: "2026-08-01T05:00:00.000Z", client: "claude" },
    ], { id: "v", self: true, port: 8723, mode: "view", projectPath: "/x/quiet", logFile: "/t/trace-1.jsonl.zst", client: "claude" }, { order: "project" });
    expect(heads).toEqual(["quiet", "busy"]);
    expect(rows.map((r: any) => cell(r, "r-title"))).toEqual(["the traced run", "the traced run", "newest finished"]);
    expect(rows[0].href).toBe("http://h.example:8723/trace");
    expect(cell(rows[0], "r-live")).toContain("viewer :8723");
    expect(rows[1].href).toBe("/view/old");
    // the bar names this server's run the way the trace page does
    expect(els.ctx.textContent).toBe("quiet/the traced run");
    // the group already says the project, so the column goes with it
    expect(html_css(await (await fetch(`${base}/dashboard`)).text())).toContain(".by-project .r-proj { display: none; }");
  });
  const mixed = [
    past({ id: "1", projectPath: "/x/one", firstPrompt: "first", endedAt: "2026-08-03T01:00:00.000Z", accounts: [{ id: "a", name: "alpha", email: "alpha@example.com", plan: "max 5x", costUsd: 2 }], costUsd: 2, quota: { at: 5, limits: [{ k: "5h", pct: 40, resetsAt: 9e12 }] } }),
    past({ id: "2", projectPath: "/x/two", firstPrompt: "second", endedAt: "2026-08-05T01:00:00.000Z", accounts: [{ id: "@relay.example.com", name: "relay.example.com", email: "", plan: "", costUsd: 3 }], costUsd: 3 }),
    past({ id: "3", projectPath: "/x/one", firstPrompt: "third", endedAt: "2026-08-04T01:00:00.000Z", accounts: [{ id: "a", name: "alpha", email: "alpha@example.com", plan: "max 5x", costUsd: 3.5 }, { id: "b", name: "beta", email: "beta@example.com", plan: "", costUsd: 0.5 }], costUsd: 4, quota: { at: 9, limits: [{ k: "5h", pct: 95, resetsAt: 9e12 }, { k: "7d", pct: 80, resetsAt: 1 }] } }),
  ];
  const liveOne = { id: "L", port: 8722, mode: "mitm", projectPath: "/x/two", firstPrompt: "now", startedAt: "2026-08-01T05:00:00.000Z", client: "claude", accounts: [{ id: "a", name: "alpha", email: "alpha@example.com", plan: "max 5x", costUsd: 1.5 }], costUsd: 1.5, tokensIn: 5000 };

  test("the list opens by time, newest first, and a live run is the newest thing there is", async () => {
    const { rows, cell, heads, chips } = await runsPage(mixed, [liveOne]);
    expect(rows.map((r: any) => cell(r, "r-title"))).toEqual(["now", "second", "third", "first"]);
    expect(heads[0]).toBe("Today"); // begun long ago, running now
    expect(cell(rows[0], "r-acct")).toBe("alpha");
    expect(cell(rows[0], "r-cost")).toBe("$1.50"); // a live run's totals so far
    expect(cell(rows[1], "r-acct")).toBe("relay.example.com"); // no account on the wire: who served it
    expect(cell(rows[2], "r-acct")).toBe("alpha +1"); // changed accounts on the way
    // the workspaces stand in the list's own order, with their counts
    expect(Object.keys(chips())).toEqual(["All", "two", "one"]);
    expect(chips().one.textContent).toBe("one 2");
  });

  test("filters come from the URL, chips count under the other filters, and a press writes the URL", async () => {
    const { rows, cell, urls, chips, els } = await runsPage(mixed, [liveOne], {}, { hash: "#runs?acct=alpha" });
    expect(rows.map((r: any) => cell(r, "r-title"))).toEqual(["now", "third", "first"]);
    expect([chips().All.textContent, chips().two.textContent, chips().one.textContent]).toEqual(["All 3", "two 1", "one 2"]);
    chips().one.onclick({});
    expect(urls.at(-1)).toBe("/dashboard#runs?ws=one&acct=alpha");
    expect(chips().one.attributes["aria-pressed"]).toBe("true");
    expect(chips().two.textContent).toBe("two 1"); // still what a press on it would show
    chips().two.onclick({ metaKey: true });
    expect(urls.at(-1)).toBe("/dashboard#runs?ws=one&ws=two&acct=alpha");
    els["clear-filters"].onclick();
    expect(urls.at(-1)).toBe("/dashboard#runs");
  });

  test("an account shows the newest word on its limits; a limit past its reset is empty again", async () => {
    const { els } = await runsPage(mixed, [liveOne]);
    const [alpha, other, beta] = els.accts.kids;
    expect(alpha.textContent).toBe("alpha5h95%7d0%");
    expect(alpha.kids[1].className).toBe("lim full");
    expect(alpha.title).toContain("alpha\t$7.00\nalpha@example.com\nplan: max 5x\n5h limit: 95%\tresets ");
    expect(alpha.title).toContain("\nlive in: two");
    expect(other.title).toBe("relay.example.com\t$3.00\nruns: 1");
    expect(beta.title).toBe("beta\t$0.50\nbeta@example.com\nruns: 1"); // its share, not the run's total or limits
  });
  const html_css = (html: string) => html.slice(html.indexOf("<style>"), html.indexOf("</style>"));

  test("/view/<run-id> renders a past run's snapshot; unknown ids 404", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-dashview-"));
    mkdirSync(join(dataDir, "instances"), { recursive: true });
    const trace = join(dataDir, "trace-y.jsonl");
    writeFileSync(trace, JSON.stringify(pair("vp1")) + "\n");
    writeFileSync(join(dataDir, "instances", "r1.json"), JSON.stringify({
      id: "r1", pid: 1, port: 9999, project: "proj", projectPath: "/x/proj",
      logFile: trace, mode: "mitm",
      startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
      pairs: 1, tokensIn: 10, tokensOut: 5,
    }));
    const s3 = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      const res = await fetch(`http://127.0.0.1:${s3.port}/view/r1`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("cctrace");
      expect(html).toContain("vp1"); // the trace's pair made it into the snapshot
      expect((await fetch(`http://127.0.0.1:${s3.port}/view/nope`)).status).toBe(404);
      // a registry path that resolves nowhere is a 404, not a crash
      writeFileSync(join(dataDir, "instances", "r2.json"), JSON.stringify({
        id: "r2", pid: 1, port: 9999, project: "p", projectPath: "/x/p",
        logFile: "/not/here.jsonl", mode: "mitm",
        startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
      }));
      const gone = await fetch(`http://127.0.0.1:${s3.port}/view/r2`);
      expect(gone.status).toBe(404);
      expect(await gone.text()).toContain("trace missing");
      // a pruned logFile whose pairs live on in the session file still opens
      const sid = "ffeeddcc-0000-1111-2222-333344445555";
      writeFileSync(join(dataDir, `session-${sid.slice(0, 8)}.jsonl`), JSON.stringify(pair("vp2")) + "\n");
      writeFileSync(join(dataDir, "instances", "r3.json"), JSON.stringify({
        id: "r3", pid: 1, port: 9999, project: "p", projectPath: "/x/p",
        logFile: join(dataDir, "trace-pruned.jsonl"), mode: "mitm", sessionId: sid,
        startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
      }));
      const merged = await fetch(`http://127.0.0.1:${s3.port}/view/r3`);
      expect(merged.status).toBe(200);
      expect(await merged.text()).toContain("vp2");
    } finally {
      s3.stop();
    }
  });

  // The route renders a DOCUMENT, and a document FOLDS (src/fold.ts): every
  // pair of the session reaches the page, and the request bodies a later
  // request re-sent become stubs. Budgeting LINES instead used to drop the
  // session down to its newest slice — a 708 MB session opened as 22% of
  // itself. The page must carry the fold fact; ?full=1 is the escape hatch.
  test("/view/<run-id> folds the page, keeps every pair, and ?full=1 loads it all", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-viewbudget-"));
    mkdirSync(join(dataDir, "instances"), { recursive: true });
    const trace = join(dataDir, "trace-big.jsonl");
    // ~30 pairs x ~100 KB: comfortably over a 1 MB budget, instant to write
    const filler = "x".repeat(100 * 1024);
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      const p = pair(`big${String(i).padStart(2, "0")}`);
      (p.request as { body: unknown }).body = { messages: [{ role: "user", content: filler }] };
      lines.push(JSON.stringify(p));
    }
    writeFileSync(trace, lines.join("\n") + "\n");
    writeFileSync(join(dataDir, "instances", "rb.json"), JSON.stringify({
      id: "rb", pid: 1, port: 9999, project: "p", projectPath: "/x/p",
      logFile: trace, mode: "mitm",
      startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-01T01:00:00.000Z",
    }));
    const s4 = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      const cut = await fetch(`http://127.0.0.1:${s4.port}/view/rb?bytes=1`);
      expect(cut.status).toBe(200);
      const cutHtml = await cut.text();
      // EVERY pair is on the page — the recording is complete
      expect(cutHtml).toContain("big00");
      expect(cutHtml).toContain("big29");
      // ...but the bodies a later request re-sent are stubs, and the page says so
      expect(cutHtml).toContain("_cctrace_stub");
      expect(cutHtml).toContain('"folded":{"superseded"');
      expect(cutHtml).not.toContain('"truncated":{"droppedLines"');
      const full = await fetch(`http://127.0.0.1:${s4.port}/view/rb?full=1`);
      expect(full.status).toBe(200);
      const fullHtml = await full.text();
      expect(fullHtml).toContain("big00");
      expect(fullHtml).not.toContain('"truncated":{"droppedLines"');
      expect(fullHtml).not.toContain('"folded":{"superseded"');
      // Compare payloads, not the shared application shell (which grows as
      // features ship independently of trace-body retention).
      const embedded = (html: string) => html.match(/window\.__PAIRS__ = (.*?);<\/script>/s)![1]!.length;
      expect(embedded(cutHtml)).toBeLessThan(embedded(fullHtml) / 4);
      // ...and nothing was destroyed: the wire bytes behind a stub are one
      // fetch away, which is what makes folding safe to do by default
      const one = await fetch(`http://127.0.0.1:${s4.port}/view/rb/pair/big00`);
      expect(one.status).toBe(200);
      const body = (await one.json()) as { id: string; request: { body: { messages: { content: string }[] } } };
      expect(body.id).toBe("big00");
      expect(body.request.body.messages[0]!.content.length).toBe(filler.length);
      const missing = await fetch(`http://127.0.0.1:${s4.port}/view/rb/pair/nope`);
      expect(missing.status).toBe(404);
    } finally {
      s4.stop();
    }
  });
});

// The dashboard as an operator surface (0.48): stopping a run, and running
// the store's archive job. Both are relays — the page talks to ONE origin
// (the server that served it) and that server addresses the target the same
// way liveness is probed: by port, proven by the run's unique id.
describe("remote stop", () => {
  test("/api/shutdown needs this run's id and a wired exit path", async () => {
    // The shared server of this file wires no onShutdown: id first, then
    // capability — a wrong id must not even learn whether stop exists.
    const wrong = await fetch(`${base}/api/shutdown`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "not-this-run" }),
    });
    expect(wrong.status).toBe(403);
    const right = await fetch(`${base}/api/shutdown`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: INSTANCE_ID }),
    });
    expect(right.status).toBe(501);
    expect((await right.json() as any).error).toContain("no remote stop");
  });

  test("a wired run stops itself, gracefully or forced", async () => {
    const calls: boolean[] = [];
    const s = createServer({
      port: 0, logDir: ".cctrace-test-none", noHistory: true, instanceId: "stop-me",
      stopKind: "run", onShutdown: ({ force }) => calls.push(force),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${s.port}/api/shutdown`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "stop-me" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body).toMatchObject({ ok: true, stopping: true, kind: "run", force: false });
      // Answer first, exit after: the callback fires off the response path.
      expect(calls).toEqual([]);
      await fetch(`http://127.0.0.1:${s.port}/api/shutdown`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "stop-me", force: true }),
      });
      await Bun.sleep(200);
      expect(calls).toEqual([false, true]);
    } finally {
      s.stop();
    }
  });

  test("/api/instances/stop relays to the named run's own port", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-stop-"));
    mkdirSync(join(dataDir, "instances"), { recursive: true });
    let stopped = 0;
    // The target: a real server on a real port, registered live.
    const target = createServer({
      port: 0, logDir: ".cctrace-test-none", noHistory: true, instanceId: "target-run",
      stopKind: "run", onShutdown: () => { stopped++; },
    });
    writeFileSync(join(dataDir, "instances", "target-run.json"), JSON.stringify({
      id: "target-run", pid: 1, port: target.port, project: "p", projectPath: "/x/p",
      logFile: join(dataDir, "trace-t.jsonl"), mode: "mitm",
      startedAt: new Date().toISOString(),
    }));
    // The relay: a different server, the one the dashboard was loaded from.
    const relay = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir, instanceId: "relay" });
    const post = (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/api/instances/stop`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      expect((await post({})).status).toBe(400);              // no id
      expect((await post({ id: "ghost" })).status).toBe(404); // not a live instance
      const ok = await post({ id: "target-run" });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, stopping: true, port: target.port });
      await Bun.sleep(200);
      expect(stopped).toBe(1);
    } finally {
      relay.stop();
      target.stop();
    }
  });
});

describe("store housekeeping", () => {
  test("/api/store reports the archive plan; the job runs a child and re-measures", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-store-"));
    const proj = join(dataDir, "traces", "-x-proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "project.json"), JSON.stringify({ path: "/x/proj" }));
    writeFileSync(join(proj, "trace-a.jsonl"), JSON.stringify(pair("sp1")) + "\n");
    writeFileSync(join(proj, "trace-b.jsonl.zst"), "already at rest");
    const s = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    const sbase = `http://127.0.0.1:${s.port}`;
    try {
      const pic = await (await fetch(`${sbase}/api/store`)).json() as any;
      expect(pic.projects).toBe(1);
      expect(pic.traces).toBe(2);
      expect(pic.plain).toBe(1);                  // only the plain .jsonl
      expect(pic.plainBytes).toBeGreaterThan(0);
      expect(pic.dirs[0].project).toBe("/x/proj");
      expect(pic.job).toBe(null);

      // The real job spawns `cctrace compress --all --yes`; here a stand-in
      // proves the plumbing: start -> running -> child output -> re-measure.
      resetArchiveJob();
      // Two starts racing at the store walk spawn ONE child: the slot is
      // claimed before the await, not after it.
      const [first, second] = await Promise.all([
        startArchive(dataDir, { argv: ["/bin/sh", "-c", "echo archiving trace-a; sleep 0.2"] }),
        startArchive(dataDir, { argv: ["/bin/sh", "-c", "echo second; sleep 0.2"] }),
      ]);
      expect(first.started).toBe(true);
      expect(second.started).toBe(false);
      expect(second.job.id).toBe(first.job.id);
      expect((await startArchive(dataDir)).started).toBe(false); // one job at a time
      const running = await (await fetch(`${sbase}/api/store`)).json() as any;
      expect(running.job.state).toBe("running");
      await Bun.sleep(900);
      const done = await (await fetch(`${sbase}/api/store`)).json() as any;
      expect(done.job.state).toBe("done");
      expect(done.job.lines).toContain("archiving trace-a");
      expect(done.job.after).toBeTruthy();
      resetArchiveJob();
    } finally {
      s.stop();
    }
  });

  test("/api/store/archive refuses a second job and cancels the running one", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-store2-"));
    mkdirSync(join(dataDir, "traces"), { recursive: true });
    const s = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      resetArchiveJob();
      await startArchive(dataDir, { argv: ["/bin/sh", "-c", "sleep 5"] });
      const second = await fetch(`http://127.0.0.1:${s.port}/api/store/archive`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      expect(second.status).toBe(409);
      expect(await second.json()).toMatchObject({ ok: false, running: true });
      const cancel = await fetch(`http://127.0.0.1:${s.port}/api/store/archive`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: '{"cancel":true}',
      });
      expect(cancel.status).toBe(200);
      await Bun.sleep(300);
      expect(currentArchiveJob()?.state).toBe("cancelled");
      resetArchiveJob();
    } finally {
      s.stop();
    }
  });

  // The dashboard's storage page draws a stacked bar per project and lists a
  // project's files on demand — both off THIS one walk, never a second one.
  test("/api/store carries bytes by state and the per-project file list", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-states-"));
    const proj = join(dataDir, "traces", "-x-states");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "project.json"), JSON.stringify({ path: "/x/states" }));
    writeFileSync(join(proj, "trace-plain.jsonl"), "x".repeat(100));
    writeFileSync(join(proj, "trace-rest.jsonl.zst"), "y".repeat(40));
    writeFileSync(join(proj, "trace-old.jsonl.gz"), "z".repeat(10));
    const s = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    try {
      const pic = await (await fetch(`http://127.0.0.1:${s.port}/api/store`)).json() as any;
      expect(pic.states).toEqual({ plain: 100, zst: 40, gz: 10, live: 0 });
      // Every byte is in exactly one state, and the states add up to the total.
      expect(pic.states.plain + pic.states.zst + pic.states.gz + pic.states.live).toBe(pic.bytes);
      const dir = pic.dirs[0];
      expect(dir.states).toEqual(pic.states);
      expect(dir.files.map((f: any) => [f.name, f.state])).toEqual([
        ["trace-plain.jsonl", "plain"],
        ["trace-rest.jsonl.zst", "zst"],
        ["trace-old.jsonl.gz", "gz"],
      ]);
      expect(dir.files[0].mtimeMs).toBeGreaterThan(0);
      expect(dir.moreFiles).toBe(0);
      // Nothing was folded away: one project, so `rest` is empty but present.
      expect(pic.rest).toEqual({ projects: 0, traces: 0, bytes: 0, states: { plain: 0, zst: 0, gz: 0, live: 0 } });
    } finally {
      s.stop();
    }
  });

  // The page can archive ONE project. That path takes a directory from a
  // browser, and the job deletes what it archives, so the path is checked
  // against this server's store before it is ever handed to a child.
  test("/api/store/archive refuses a dir outside this store", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cctrace-dirguard-"));
    mkdirSync(join(dataDir, "traces", "-x-guard"), { recursive: true });
    const s = createServer({ port: 0, logDir: ".cctrace-test-none", noHistory: true, dataDir });
    const post = (body: unknown) => fetch(`http://127.0.0.1:${s.port}/api/store/archive`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      resetArchiveJob();
      for (const dir of [tmpdir(), join(dataDir, "traces"), join(dataDir, "traces", "..", "..", "etc"), join(dataDir, "traces", "-x-nope"), 7]) {
        expect((await post({ dir })).status).toBe(400);
      }
      expect(currentArchiveJob()).toBe(null); // nothing was ever spawned
      // The one shape that is allowed: a real project dir inside the store.
      expect(storeDirArg(dataDir, join(dataDir, "traces", "-x-guard"))).toBe(join(dataDir, "traces", "-x-guard"));
      expect(storeDirArg(dataDir, join(dataDir, "traces"))).toBe(null);
    } finally {
      s.stop();
    }
  });

  test("a server without a data dir has no store", async () => {
    expect((await fetch(`${base}/api/store`)).status).toBe(501);
  });
});
