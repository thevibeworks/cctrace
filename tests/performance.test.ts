import { test, expect, describe } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, statSync, chmodSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { gzipSync } from "zlib";
import { perfMode, parseCliArgs } from "../src/args";
import { resolveClaudeBashWrapper } from "../src/detect";
import { SAMPLE_LIMIT, StreamMeter, outputScanner, isOutputEvent } from "../src/performance";
import { bodyTimings, captureTee } from "../src/stream";
import { startProxy } from "../src/proxy";
import { RunMeter, peakKiB } from "../src/perf-run";
import { chunkCsv, performanceFold, performanceReport, renderPerformance, targetPairs } from "../src/perf-report";
import { registerInstance } from "../src/instances";
import { resolveTraceFiles } from "../src/view";
import { chunkLabel, streamRate, originReportedMs, timingSection } from "../src/perf-view";
import { createTraceLog } from "../src/trace-log";
import { redactCapture } from "../src/redact";
import { renderSnapshot } from "../src/ui";
import { bootSnapshotPage } from "./dom-stub";
import { createUpstream, pinnedEnv, PINNED_CLIENT_ENV, requiredProxy, upstreamRoute } from "../src/upstream";
import type { TracePair } from "../src/types";

const enc = new TextEncoder();
const frame = (delta: any) => "event: content_block_delta\r\ndata: " +
  JSON.stringify({ type: "content_block_delta", delta }) + "\r\n\r\n";

function timing() {
  const m = new StreamMeter(0, "chunks");
  m.sent(0, 1_000_000, 1_001_000, 20);
  m.sent(1_010_000, 251_000_000, 251_004_000, 11);
  m.token();
  m.sent(251_006_000, 261_000_000, 261_002_000, 16);
  m.end();
  return m.finish();
}
function pair(): TracePair {
  return {
    id: "fixture", client: "claude", duration: 1251, loggedAt: "x",
    request: { timestamp: 1, url: "https://stream.invalid/v1/messages", method: "POST", headers: {},
      bodyBytes: 123, body: { model: "fixture", stream: true, messages: [{role: "user", content: "private sentence"}] } },
    response: { timestamp: 1.3, status: 200, bodyBytes: 47, headers: { "server-timing": "x-originResponse;dur=21" },
      body: { usage: { input_tokens: 2, output_tokens: 5 } }, perf: { ...timing(), endUs: 1_251_000 },
      firstByteMs: 1, firstTokenMs: 251 },
  };
}

describe("stream clocks", () => {
  test("different units, interval denominators, percentiles and inclusive stall threshold", () => {
    const t = timing();
    expect(t.chunks).toBe(3);
    expect(t.samples).toEqual([1000,20,1000,0,251000,11,4000,9,261000,16,2000,2]);
    expect(t.gapUs).toEqual({ total: 260000, max: 250000, p50: 10000, p95: 250000, p99: 250000, sd: 120000 });
    expect(t.holdNs).toEqual({ total: 7000, max: 4000, p50: 2000, p95: 4000, p99: 4000, sd: 1247 });
    expect(t.pullUs?.max).toBe(9);
    expect(t.firstTokenChunk).toBe(2);
    expect(t.firstTokenEnqueueUs).toBe(251004);
    expect(t.stalls).toBe(1);
    expect(chunkLabel(t.samples!, 1)).toContain("gap 250ms");
  });

  test("summary drops samples and the prefix limit does not hide a later stall or peak", () => {
    for (const mode of ["summary","chunks"] as const) {
      const m = new StreamMeter(0, mode);
      for (let i = 0; i < SAMPLE_LIMIT; i++) m.sent(i*10, i*10+3, i*10+5, 1);
      m.sent(1_000_000, 500_000_000, 501_000_000, 9);
      m.end();
      const t = m.finish();
      expect(t.chunks).toBe(SAMPLE_LIMIT + 1);
      expect(t.samples?.length ?? 0).toBe(mode === "summary" ? 0 : SAMPLE_LIMIT * 4);
      expect(t.stalls).toBe(1);
      expect(t.holdNs?.max).toBe(1_000_000);
      expect(t.holdNs?.p95).toBeUndefined();
      expect(t.gapUs?.max).toBeGreaterThan(490000);
    }
  });

  test("only the chunk completing a real delta gets TTFT, including at every UTF-8/CRLF split", () => {
    const setup = ": keepalive\r\n\r\n" + frame({ text: "" }) + frame({ signature: "opaque" }) +
      'data: {"object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant"}}]}\n\n';
    const event = enc.encode(frame({text:"测"}));
    for (let i=1; i < event.length; i++) {
      const scan = outputScanner();
      expect(scan(enc.encode(setup))).toBe(false);
      const complete = scan(event.slice(0,i));
      expect(complete).toBe(i === event.length - 1); // last CR already ended the event
      if (!complete) expect(scan(event.slice(i))).toBe(true);
    }
    expect(outputScanner()(enc.encode("data: {bad}\n\n" + frame({ partial_json: "{" })))).toBe(true);
    expect(outputScanner()(enc.encode("data: " + "x".repeat(70000) + "\n\n" + frame({ thinking: " " })))).toBe(true);
    // One event over the limit is not parsed. Its first bytes still say what it is.
    const huge = "z".repeat(300_000);
    expect(outputScanner()(enc.encode(frame({ type: "text_delta", text: huge })))).toBe(true);
    expect(outputScanner()(enc.encode(frame({ type: "signature_delta", signature: huge })))).toBe(false);
    expect(outputScanner()(enc.encode(`data: {"type":"response.output_text.delta","delta":"${huge}"}\n\n`))).toBe(true);
    expect(outputScanner()(enc.encode(`data: {"type":"response.created","response":{"instructions":"content_block_delta ${huge}"}}\n\n`))).toBe(false);
    const pieces = outputScanner(), bytesOf = enc.encode(frame({ type: "text_delta", text: huge }));
    let hits = 0;
    for (let i = 0; i < bytesOf.length; i += 16_384) if (pieces(bytesOf.slice(i, i + 16_384))) { hits++; break; }
    expect(hits).toBe(1);
    expect(isOutputEvent({ type:"response.output_text.delta", delta: "ok" })).toBe(true);
    expect(isOutputEvent({ type:"response.created" })).toBe(false);
    const scan = outputScanner();
    const bytes = enc.encode(frame({text:"測"}).replaceAll("\r\n","\r"));
    for (const byte of bytes.slice(0,-1)) expect(scan(new Uint8Array([byte]))).toBe(false);
    expect(scan(bytes.slice(-1))).toBe(true);
    expect(isOutputEvent({ object:"chat.completion.chunk", choices:[{delta:{content:"ok"}}] })).toBe(true);
    expect(isOutputEvent({ object:"chat.completion.chunk", choices:[] })).toBe(false);
  });

  test("cancel drains capture only, without imaginary forwards or TTFT", async () => {
    const meter = new StreamMeter(Bun.nanoseconds(), "chunks");
    const src = new ReadableStream<Uint8Array>({ start(c) {
      c.enqueue(enc.encode(frame({ text: "x" }))); c.enqueue(enc.encode("more")); c.close();
    }});
    const { stream, captured } = captureTee(src, { meter });
    await stream.cancel();
    const result = await captured;
    expect(result.text).toContain("more");
    const p = meter.finish();
    expect(p.cancelled).toBe(true);
    expect(p.chunks).toBe(0);
    expect(p.drained).toBe(2);
    expect(p.firstTokenUs).toBeUndefined();
    expect(p.holdNs).toBeUndefined();
    expect(p.gapUs).toBeUndefined();
  });

  test("a slow consumer delays a pull without adding the pause to pump time", async () => {
    const meter = new StreamMeter(Bun.nanoseconds(), "chunks");
    const src = new ReadableStream<Uint8Array>({ start(c) {
      for (let i=0; i<4; i++) c.enqueue(enc.encode(frame({ text: "hello" })));
      c.close();
    }});
    const { stream, captured } = captureTee(src, { meter });
    const reader = stream.getReader();
    await reader.read();
    await Bun.sleep(35);
    while (!(await reader.read()).done) {}
    expect((await captured).complete).toBe(true);
    const t = meter.finish();
    expect(t.chunks).toBe(4);
    expect(t.pullUs!.max).toBeGreaterThan(20_000);
    expect(t.gapUs!.max).toBeGreaterThanOrEqual(t.pullUs!.max);
    expect(t.firstTokenChunk).toBe(1);
  });

  test("empty and errored responses settle; one read gives no jitter or rate", async () => {
    for (const fail of [true, false]) {
      const meter = new StreamMeter(Bun.nanoseconds(),"chunks");
      let sent = false;
      const {stream, captured} = captureTee(new ReadableStream<Uint8Array>({ pull(c) {
        if (!fail) return c.close();
        if (sent) return c.error(new Error("closed"));
        c.enqueue(enc.encode(frame({ text:"x" }))); sent = true;
      }}), {meter});
      await new Response(stream).text().catch(() => {});
      const body = await captured;
      expect(body.complete).toBe(!fail);
      const t = bodyTimings(0, meter, body.firstByteAt, body.firstTokenAt);
      expect(t.perf!.chunks).toBe(fail ? 1 : 0);
      expect(t.perf!.gapUs).toBeUndefined();
      expect(t.firstTokenMs != null).toBe(fail);
    }
  });

  test("the rate counts every output token after the first one, and says nothing about a reply that came in one burst", () => {
    const p = pair(); // first token at 251ms, end at 1251ms
    expect(streamRate(p, { output: 100 })).toBe(100);
    p.duration = 254;
    expect(streamRate(p, { output: 479 })).toBeNull();
    delete p.response!.firstTokenMs;
    expect(streamRate(p, { output: 479 })).toBeNull();
  });
});

test("both live fields and on-disk cost survive flush, summary and opt-out", async () => {
  const text = 'event: ping\ndata: {}\n\n' + frame({ text: "ok" });
  const upstream = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:() =>
    new Response(text, { headers: { "content-type": "text/event-stream" } }) });
  try {
    for (const perf of ["off", "summary", "chunks"] as const) {
      const pairs: TracePair[] = [];
      const proxy = startProxy({ targetHost:"127.0.0.1:"+upstream.port, targetScheme:"http",
        perf, onPair:p => pairs.push(p) });
      try {
        for (const endpoint of ["messages","messages/count_tokens"]) {
          const r = await fetch("http://127.0.0.1:"+proxy.port+"/v1/"+endpoint, { method:"POST", body:"{}" });
          expect(await r.text()).toBe(text);
          await proxy.flush();
        }
        expect(pairs.length).toBe(2);
        expect(pairs[1]!.response?.perf).toBeUndefined();
        const r = pairs[0]!.response!;
        expect(r.firstTokenMs).toBeGreaterThanOrEqual(0);
        expect(r.bodyBytes).toBe(enc.encode(text).length);
        if (perf === "off") expect(r.perf).toBeUndefined();
        else {
          const p = r.perf!;
          expect(p.attempts).toBe(1);
          expect(p.headersUs).toBeGreaterThanOrEqual(p.dispatchUs);
          expect(p.firstTokenUs!).toBeGreaterThanOrEqual(p.headersUs);
          expect(p.endUs).toBeGreaterThanOrEqual(p.firstTokenUs!);
          expect(p.redactUs).toBeGreaterThanOrEqual(0);
          expect(p.sinkWaitUs).toBeGreaterThanOrEqual(0);
          expect(!!p.samples).toBe(perf === "chunks");
        }
      } finally { proxy.stop(); }
    }
  } finally { upstream.stop(true); }
});

test("report uses pooled observations, separate legacy calls and explicit exclusions", () => {
  const f = performanceFold();
  const p = pair();
  f.add(p);
  const cancelled = { ...pair(), id: "b" }; cancelled.response!.perf!.cancelled = true; f.add(cancelled);
  const truncated = { ...pair(), id: "c" }; truncated.response!.truncated = true; f.add(truncated);
  const legacy = { ...pair(), id: "d" }; delete legacy.response!.perf; f.add(legacy);
  const report = f.result();
  expect(report.groups).toHaveLength(2);
  const g = report.groups[0]!;
  expect(g.excluded).toBe(2);
  expect(g.sampled).toBe(3);
  expect(g.metrics.holdUs!.n).toBe(3);
  expect(g.metrics.gapMs!.n).toBe(2);
  expect(g.metrics.tokensPerSecond!.mean).toBeCloseTo(5);
  expect(g.metrics.originReportedMs!.mean).toBe(21);
  expect(report.groups[1]!.metrics.holdUs).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("private sentence");
  expect(chunkCsv(p, 5).split("\n")[1]).toBe("5,2,251000,11,4000,250000,9,249990,250003,1,0,0");
  expect(g.metrics.enqueueGapMs!.max).toBeCloseTo(250.003);
  expect(g.enqueueStalls).toBe(1);
  expect(chunkCsv(legacy, 6)).toBe("");
  expect(chunkCsv(cancelled, 7)).toContain(",1,0\n");
  expect(originReportedMs({"server-timing":"other;dur=4, x-originResponse;dur=12.25;desc=unknown"})).toBe(12.25);
  expect(originReportedMs({"server-timing":"x-originResponse;dur=7bad"})).toBeUndefined();
});

test("timing inspector boots offline, rejects HTML and keeps legacy pages usable", () => {
  const p = pair();
  const legacy = pair(); legacy.id = "old"; delete legacy.response!.perf;
  const page = bootSnapshotPage(renderSnapshot([p,legacy]));
  page.goto("#/p/fixture");
  expect(page.errors).toEqual([]);
  expect(page.els["detail"]!.innerHTML).toContain('aria-label="Inspect chunk"');
  page.goto("#/p/old");
  expect(page.els["detail"]!.innerHTML).not.toContain("perf-plot");
  const poisoned = { ...timing(), samples: [0, '"><img src=x>', 0, 2], chunks:"<script>" } as any;
  expect(timingSection(poisoned)).not.toContain("<img");
  expect(timingSection(poisoned)).not.toContain("<script>");
});

test("log costs count redacted bytes exactly, including Unicode, without a second append", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-"));
  try {
    const path = join(dir, "input.jsonl");
    writeFileSync(path, "");
    const meter = new RunMeter();
    const log = createTraceLog(path, { meter });
    const p = pair(); p.request.body = { password: "private", text: "测" };
    log.append(redactCapture(p));
    const snap = meter.snapshot();
    expect(snap.records).toBe(1);
    expect(snap.jsonlBytes).toBe(statSync(path).size);
    expect(snap.writeUs).toBeGreaterThanOrEqual(0);
    expect((await log.read(p.id))?.request.body).toEqual({password: "[REDACTED]", text:"测"});
    expect(p.response!.perf!.redactUs).toBeUndefined();
    for (const suffix of ["", ".gz", ".zst"]) {
      const data = Buffer.from(JSON.stringify(pair())+"\n{torn\n");
      const file = join(dir, "read.jsonl"+suffix);
      writeFileSync(file,suffix===".gz" ? gzipSync(data) : suffix ? Bun.zstdCompressSync(data) : data);
      const child = Bun.spawnSync([process.execPath,join(import.meta.dir,"../src/cli.ts"),"perf",file,"--json"], { env: { ...process.env, CCTRACE_DATA_DIR: dir } });
      expect(child.exitCode).toBe(0);
      const out = JSON.parse(child.stdout.toString());
      expect(out.damage.torn).toBe(1);
      expect(out.groups[0].metrics.holdUs.p95).toBe(4);
      expect(out.diskBytes).toBe(statSync(file).size);
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("CLI limits and wrapper detection", () => {
  const {values} = parseCliArgs(["--perf","summary","--","--perf","off"]);
  expect(perfMode(values.perf)).toBe("summary");
  expect(perfMode()).toBe("chunks");
  expect(() => perfMode("full")).toThrow("must be");
  const dir = mkdtempSync(join(tmpdir(),"wrapper-"));
  const file = join(dir,"tool");
  try {
    for (const sh of ["bash","sh"]) {
      writeFileSync(file,'#!/bin/'+sh+'\nexec "/fake/client" "$@"\n');
      chmodSync(file,0o700);
      expect(resolveClaudeBashWrapper(file)).toBe("/fake/client");
    }
    writeFileSync(file,'\x7fELF\0\0exec "/fake/client"');
    expect(resolveClaudeBashWrapper(file)).toBeNull();
    expect(resolveClaudeBashWrapper(process.execPath)).toBeNull();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("a required proxy rejects invalid config and overrides NO_PROXY on every attempt", async () => {
  for (const bad of ["", "socks5://localhost:1080", "http://user:secret@localhost", "http://localhost/p"]) {
    expect(() => requiredProxy({CCTRACE_REQUIRED_PROXY:bad})).toThrow(/HTTP proxy address/);
  }
  const pin = "http://127.0.0.1:9123";
  expect(upstreamRoute("https://stream.invalid", { CCTRACE_REQUIRED_PROXY:pin, NO_PROXY:"*" })).toBe(pin);
  const prev = process.env.CCTRACE_REQUIRED_PROXY;
  try {
    process.env.CCTRACE_REQUIRED_PROXY = pin;
    const seen: string[] = [];
    const up = createUpstream({retryMs:1500, sleep:async()=>{}, report:()=>{},
      fetch:async(_url,init) => { seen.push((init as any).proxy); throw Object.assign(new Error(),{code:"ECONNREFUSED"}); }});
    await expect(up.fetch("https://stream.invalid",{redirect:"manual"},true)).rejects.toThrow("connection");
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every(v => v===pin)).toBe(true);
  } finally { if (prev===undefined) delete process.env.CCTRACE_REQUIRED_PROXY; else process.env.CCTRACE_REQUIRED_PROXY=prev; }
});


test("a stopped pinned proxy never reaches a reachable synthetic origin, even with NO_PROXY=*", async () => {
  let calls = 0;
  const origin = Bun.serve({hostname:"127.0.0.1", port:0, fetch:() => { calls++; return new Response("unexpected"); }});
  const refused = Bun.serve({hostname:"127.0.0.1", port:0, fetch:() => new Response("unexpected")});
  const pin = "http://127.0.0.1:"+refused.port;
  await refused.stop(true);
  const saved = { CCTRACE_REQUIRED_PROXY:process.env.CCTRACE_REQUIRED_PROXY, NO_PROXY:process.env.NO_PROXY, no_proxy:process.env.no_proxy };
  try {
    process.env.NO_PROXY = "*";
    process.env.CCTRACE_REQUIRED_PROXY = pin;
    const upstream = createUpstream({report:()=>{}});
    for (const [upper, lower] of [["*",""],["","127.0.0.1"],["",""]] as const) {
      process.env.NO_PROXY = upper;
      process.env.no_proxy = lower;
      let failed = false;
      try { await upstream.fetch("http://127.0.0.1:"+origin.port+"/fixture", {method:"POST",body:"fixture"}, true); }
      catch { failed = true; }
      expect(calls).toBe(0);
      expect(failed).toBe(true);
    }
  } finally {
    for (const [k,v] of Object.entries(saved)) {
      if (v===undefined) delete process.env[k]; else process.env[k]=v;
    }
    origin.stop(true);
  }
});

// A finished run is several files under other names than the one its registry
// entry holds: closed parts, and an archive where the live .jsonl was.
test("perf reads every part of a run and finds what tracing it cost after it was archived", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-run-"));
  try {
    const line = (id: string) => Buffer.from(JSON.stringify({ ...pair(), id }) + "\n");
    writeFileSync(join(dir, "trace-x.part001.jsonl.zst"), Bun.zstdCompressSync(line("a")));
    writeFileSync(join(dir, "trace-x.jsonl.zst"), Bun.zstdCompressSync(line("b")));
    const cost = new RunMeter().snapshot();
    const run = registerInstance(dir, { port: 1, cwd: dir, client: "claude", pid: 1, startedAt: new Date().toISOString(), logFile: join(dir, "trace-x.jsonl") } as any);
    run.update({ pairs: 2, performance: cost } as any);
    run.tombstone();
    const { files } = await resolveTraceFiles(join(dir, "trace-x.jsonl"), dir);
    expect(files.map((f) => basename(f))).toEqual(["trace-x.part001.jsonl.zst", "trace-x.jsonl.zst"]);
    const report = await performanceReport(files, dir);
    expect(report.records).toBe(2);
    expect(report.process).toEqual(cost);
    // The list was made while the part was still plain; it is archived by now.
    const stale = files.map((f) => f.replace(".zst", ""));
    expect(await performanceReport(stale, dir)).toEqual(report);
    expect(renderPerformance(report)).toContain("cctrace itself:");
    // One part of it is not the run, so the run's cost is not its cost.
    expect((await performanceReport(files.slice(0, 1), dir)).process).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a pinned run's client keeps loopback direct, and the run itself refuses any way around the proxy", async () => {
  const pin = "http://127.0.0.1:9123";
  const saved = Object.fromEntries(["CCTRACE_REQUIRED_PROXY", ...Object.keys(pinnedEnv(pin))].map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, pinnedEnv(pin), { CCTRACE_REQUIRED_PROXY: pin });
    const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("dev server") });
    // What the traced agent's own tools do with this environment.
    const env = { PATH: process.env.PATH!, ...pinnedEnv(pin), ...PINNED_CLIENT_ENV };
    const child = Bun.spawn([process.execPath, "-e", `console.log(await (await fetch("http://127.0.0.1:${origin.port}/")).text())`], { env, stdout: "pipe" });
    expect((await new Response(child.stdout).text()).trim()).toBe("dev server");
    origin.stop(true);
    const sent: string[] = [];
    const up = createUpstream({ report: () => {}, fetch: async (url, init) => { sent.push(url + " " + (init as any).proxy); return new Response("ok"); } });
    await up.fetch("https://stream.invalid/", {}, true);
    expect(sent).toEqual(["https://stream.invalid/ " + pin]);
    process.env.NO_PROXY = "localhost";
    await expect(up.fetch("https://stream.invalid/", {}, true)).rejects.toThrow("CCTRACE_NO_PROXY");
    expect(sent).toHaveLength(1);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("the client word after a flag says where it goes", () => {
  expect(() => parseCliArgs(["--no-open", "codex"])).toThrow("the client goes first:  cctrace codex --no-open");
});

// Through the CLI, because the environment it gives itself is what decides:
// Bun matches NO_PROXY more widely than by name (llm.localhost, localhost.).
test("a pinned run never reaches an origin directly, whatever it is called, and its client still reaches localhost", async () => {
  let direct = 0; // connections, not requests: a failed TLS handshake got there too
  const origin = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { direct++; s.end(); }, data() {} } });
  const dir = mkdtempSync(join(tmpdir(), "pin-"));
  try {
    const client = join(dir, "client");
    writeFileSync(client, `#!/bin/bash
curl -s -o /dev/null -w "model call %{http_code}\\n" -X POST "$ANTHROPIC_BASE_URL/v1/messages" -d '{}'
echo "no_proxy $NO_PROXY"
`);
    chmodSync(client, 0o755);
    for (const host of ["llm.localhost", "localhost.", "127.0.0.1"]) {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "--mode", "base-url", "--static", "--no-open", "--no-update-check", "--upstream-retry", "0", "--claude-path", client], {
        cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH!, HOME: dir, CCTRACE_DATA_DIR: dir, CCTRACE_REQUIRED_PROXY: "http://127.0.0.1:1", ANTHROPIC_BASE_URL: `http://${host}:${origin.port}` },
      });
      const out = await new Response(child.stdout).text();
      expect(out).toContain("model call 502");
      expect(out).toContain("no_proxy localhost,127.0.0.1,::1");
    }
    expect(direct).toBe(0);
  } finally { origin.stop(true); rmSync(dir, { recursive: true, force: true }); }
}, 20_000);

test("a pair that a merged session file repeats is read once, for the report and for the CSV", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perf-merged-"));
  try {
    const line = (id: string) => JSON.stringify({ ...pair(), id }) + "\n";
    const files = ["session-x.jsonl", "trace-1.jsonl"].map((f) => join(dir, f));
    writeFileSync(files[0]!, line("a") + line("b"));
    writeFileSync(files[1]!, line("b"));
    const read: string[] = [];
    for await (const p of targetPairs(files, {})) read.push(p.id);
    expect(read).toEqual(["a", "b"]);
    expect((await performanceReport(files, dir)).records).toBe(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a row that covers only some of the calls says how many", async () => {
  const f = performanceFold();
  f.add(pair());
  const burst = { ...pair(), id: "s" };
  burst.duration = 260;
  f.add(burst);
  const text = renderPerformance({ ...f.result(), diskBytes: 0, damage: { torn: 0, invalid: 0 }, process: undefined });
  expect(text).toMatch(/first output  +/);
  expect(text).toContain("tokens per second (1 call)");
});

test("peak memory reads the same whether the system counts KiB or bytes", () => {
  const rss = 80 * 1024 * 1024, peak = 90 * 1024;
  expect(peakKiB(peak, rss)).toBe(peak);
  expect(peakKiB(peak * 1024, rss)).toBe(peak);
});

test("the fields older than 0.56 mean what they did: the first delta counts even when it is empty", async () => {
  for (const meter of [undefined, new StreamMeter(Bun.nanoseconds(), "chunks")]) {
    const start = Date.now();
    const { stream, captured } = captureTee(new ReadableStream<Uint8Array>({ async start(c) {
      c.enqueue(enc.encode(frame({ type: "thinking_delta", thinking: "" })));
      await Bun.sleep(60);
      c.enqueue(enc.encode(frame({ type: "text_delta", text: "hi" })));
      c.close();
    } }), { meter });
    await new Response(stream).text();
    const { firstByteAt, firstTokenAt } = await captured;
    const t = bodyTimings(start, meter, firstByteAt, firstTokenAt);
    expect(t.firstTokenMs!).toBeLessThan(40);
    if (meter) expect(t.perf!.firstTokenUs!).toBeGreaterThan(45_000);
  }
});
