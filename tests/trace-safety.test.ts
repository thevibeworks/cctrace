// Every trace file has other writers: a run appends to it, another process
// archives or purges it. These tests put such a writer in the middle of a
// slow step and check that nothing it wrote is lost.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyCompact, planCompact } from "../src/compact";
import { parseTraceText, readTraceText } from "../src/history";
import { applyCompress, applyPurge, planCompress, planPurge, purgePairsById, tmpNameFor, zstd } from "../src/storage";
import { wireTables } from "../src/clients";
import { registerInstance } from "../src/instances";
import { createServer } from "../src/server";
import { traceFacts } from "../src/session-index";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cctrace-safety-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let seq = 0;
const pair = (id: string, url = "https://api.anthropic.com/v1/messages", content = "hi") => ({
  id, request: { timestamp: ++seq, method: "POST", url, headers: {}, body: { model: "m", messages: [{ role: "user", content }] } },
  response: { timestamp: seq, status: 200, headers: {}, body: {} }, duration: 1, loggedAt: "x",
});
const line = (p: object) => JSON.stringify(p) + "\n";
const ids = (path: string) => parseTraceText(readTraceText(path)).map((p) => p.id);
const path = () => join(dir, "trace-1.jsonl");
const zst = () => `${path()}.zst`;
const tick = () => new Promise((r) => setImmediate(r));

/** Runs `other` once the archiver is writing its output. */
async function whileArchiving(other: () => void) {
  while (!existsSync(tmpNameFor(zst())) && !existsSync(zst())) await tick();
  other();
}

describe("archiving a trace another process archives too", () => {
  const big = () => Array.from({ length: 40 }, (_, i) => line(pair(`p${i}`, undefined, String(i).repeat(100_000)))).join("");

  test("a late line does not cost the archive the other one finished", async () => {
    writeFileSync(path(), big());
    const ours = applyCompress(planCompress(dir, Date.now()), { keepJsonl: false });
    appendFileSync(path(), line(pair("late")));
    await whileArchiving(() => { writeFileSync(zst(), zstd(readFileSync(path()))); unlinkSync(path()); });
    const res = await ours;
    expect(res.archived).toHaveLength(0);
    expect(ids(zst())).toHaveLength(41);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("the archive is in the session index under its own name", async () => {
    writeFileSync(path(), big());
    await applyCompress(planCompress(dir, Date.now()), { keepJsonl: false });
    let decoded = false;
    await traceFacts(zst(), () => { decoded = true; });
    expect(decoded).toBe(false);
  });

  test("the session index is read again after another process wrote it", async () => {
    for (const n of ["a", "b"]) writeFileSync(join(dir, `trace-${n}.jsonl`), line(pair(n)));
    const facts = async (n: string) => { let read = false; const { sids } = await traceFacts(join(dir, `trace-${n}.jsonl`), () => { read = true; }); return { read, sids: [...sids] }; };
    await facts("a");
    await facts("b");
    const index = join(dir, "sessions.json");
    const theirs = JSON.parse(readFileSync(index, "utf8"));
    theirs.files["trace-b.jsonl"].sids = ["from-another-process"];
    writeFileSync(`${index}.1.tmp`, JSON.stringify(theirs));
    renameSync(`${index}.1.tmp`, index);
    expect(await facts("b")).toEqual({ read: false, sids: ["from-another-process"] });
  });

  test("an older view of the trace does not replace a fuller archive", async () => {
    writeFileSync(path(), big());
    const ours = applyCompress(planCompress(dir, Date.now()), { keepJsonl: false });
    const fuller = zstd(big() + line(pair("late")));
    await whileArchiving(() => { writeFileSync(zst(), fuller); unlinkSync(path()); });
    await ours;
    expect(ids(zst())).toContain("late");
  });
});

describe("rewriting a trace a run is appending to", () => {
  const cat = (url: string) => (url.includes("telemetry") ? "telemetry" : "messages");
  const drop = new Set(["telemetry"]);
  /** The nth call of one conversation: it sends all of it again. */
  const grown = (n: number) => {
    const p = pair(`m${n}`);
    p.request.body.messages = Array.from({ length: n * 2 - 1 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"x".repeat(2000)}` }));
    return p;
  };
  /** Categorizes like `f`, and appends a call the first time it is asked. */
  const appending = <T extends (...a: any[]) => string>(f: T) => {
    let done = false;
    return ((...a: any[]) => {
      if (!done) { done = true; appendFileSync(path(), line(pair("late"))); }
      return f(...a);
    }) as T;
  };

  test("purge skips the file instead of dropping the new call", () => {
    writeFileSync(path(), line(pair("a")) + line(pair("t", "https://x/telemetry")));
    const res = applyPurge(planPurge(dir, drop, cat), appending(cat), drop);
    expect(res.skipped).toEqual(["trace-1.jsonl"]);
    expect(ids(path())).toEqual(["a", "t", "late"]);
  });

  test("purge does not remove a file that is empty but for the new call", () => {
    writeFileSync(path(), line(pair("t", "https://x/telemetry")));
    const res = applyPurge(planPurge(dir, drop, cat), appending(cat), drop);
    expect(res.skipped).toEqual(["trace-1.jsonl"]);
    expect(ids(path())).toEqual(["t", "late"]);
  });

  test("compact skips the file instead of dropping the new call", () => {
    writeFileSync(path(), [1, 2, 3].map((n) => line(grown(n))).join(""));
    const plan = planCompact(dir, () => "messages", wireTables());
    expect(plan.files).toHaveLength(1);
    const res = applyCompact(plan, appending(() => "messages"), wireTables());
    expect(res.skipped).toEqual(["trace-1.jsonl"]);
    expect(ids(path())).toEqual(["m1", "m2", "m3", "late"]);
  });

  // The command itself: who has a trace open is read from the registry.
  const purgeWhileOpenIn = async (mode: string) => {
    writeFileSync(path(), line(pair("a")) + line(pair("t", "https://api.anthropic.com/api/event_logging/batch")));
    const data = mkdtempSync(join(tmpdir(), "cctrace-safety-data-"));
    const holder = registerInstance(data, { id: "h", pid: 1, port: 1, project: "p", projectPath: "", logFile: path(), mode, client: "claude", startedAt: new Date().toISOString() });
    try {
      const run = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "purge", "--dir", dir, "--drop", "telemetry", "--yes"],
        { env: { ...process.env, CCTRACE_DATA_DIR: data }, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(run.stdout).text();
      expect(await run.exited).toBe(0);
      return out;
    } finally { holder.unregister(); rmSync(data, { recursive: true, force: true }); }
  };

  test("cctrace purge leaves a recording run's file alone and says so", async () => {
    const out = await purgeWhileOpenIn("mitm");
    expect(out).toContain("Left alone, a run is recording: trace-1.jsonl");
    expect(ids(path())).toEqual(["a", "t"]);
  });

  test("cctrace purge works on a trace that is only open in a viewer", async () => {
    expect(await purgeWhileOpenIn("view")).toContain("Rewrote 1 trace(s)");
    expect(ids(path())).toEqual(["a"]);
  });

  test("the page's compact folds its own run's file, not another run's", async () => {
    const thread = [1, 2, 3].map((n) => line(grown(n))).join("");
    const mine = path(), theirs = join(dir, "trace-2.jsonl");
    writeFileSync(mine, thread);
    writeFileSync(theirs, thread);
    const data = mkdtempSync(join(tmpdir(), "cctrace-safety-data-"));
    const entry = { pid: 1, port: 1, project: "p", projectPath: "", mode: "mitm", client: "claude", startedAt: new Date().toISOString() };
    const runs = [mine, theirs].map((logFile, i) => registerInstance(data, { ...entry, id: `r${i}`, logFile }));
    const server = createServer({ port: 0, logDir: dir, logFile: mine, dataDir: data, noHistory: true, instanceId: "r0" });
    try {
      const res = await (await fetch(`http://127.0.0.1:${server.port}/api/compact`, { method: "POST", body: '{"apply":true}' })).json();
      expect(res).toMatchObject({ ok: true, rewritten: 1, skipped: 0 });
      expect(readFileSync(theirs, "utf8")).toBe(thread);
      expect(ids(mine)).toEqual(["m1", "m2", "m3"]);
    } finally { server.stop(); for (const r of runs) r.unregister(); rmSync(data, { recursive: true, force: true }); }
  });

  test("purge and compact never plan a file a run is recording", () => {
    writeFileSync(path(), line(pair("a")) + line(pair("t", "https://x/telemetry")));
    const live = new Set([path()]);
    const plan = planPurge(dir, drop, cat, live);
    expect(plan.files).toEqual([]);
    expect(plan.live).toEqual(["trace-1.jsonl"]);
    expect(planCompact(dir, () => "telemetry", wireTables(), live)).toMatchObject({ files: [], live: ["trace-1.jsonl"] });
  });
});

// Every write to /dev/full fails with ENOSPC, the way a full disk does.
describe.if(existsSync("/dev/full"))("on a full disk", () => {
  const cat = (url: string) => (url.includes("telemetry") ? "telemetry" : "messages");
  const drop = new Set(["telemetry"]);
  const body = () => line(pair("a")) + line(pair("t", "https://x/telemetry"));
  const leftovers = () => readdirSync(dir).filter((f) => f.endsWith(".tmp"));

  test("archiving keeps the trace, says why, and leaves no .tmp", async () => {
    writeFileSync(path(), body());
    symlinkSync("/dev/full", tmpNameFor(zst()));
    const res = await applyCompress(planCompress(dir, Date.now()), { keepJsonl: false });
    expect(res.skipped).toEqual([]);
    expect(res.failed).toMatchObject([{ name: "trace-1.jsonl", error: expect.stringContaining("ENOSPC") }]);
    expect(ids(path())).toEqual(["a", "t"]);
    expect(existsSync(zst())).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  test("purge keeps the trace, says why, and leaves no .tmp", () => {
    writeFileSync(path(), body());
    symlinkSync("/dev/full", tmpNameFor(path()));
    const res = applyPurge(planPurge(dir, drop, cat), cat, drop);
    expect(res.failed).toMatchObject([{ name: "trace-1.jsonl", error: expect.stringContaining("ENOSPC") }]);
    expect(ids(path())).toEqual(["a", "t"]);
    expect(leftovers()).toEqual([]);
  });

  test("the web purge keeps the trace and leaves no .tmp", () => {
    writeFileSync(path(), body());
    symlinkSync("/dev/full", tmpNameFor(path()));
    const res = purgePairsById([path()], new Set(["t"]));
    expect(res).toMatchObject({ skipped: ["trace-1.jsonl"], droppedCount: 0 });
    expect(ids(path())).toEqual(["a", "t"]);
    expect(leftovers()).toEqual([]);
  });
});

// The helper is best-effort and quiet: a mistake in it shows only as traces
// that stay plain.
test("the exit helper archives the runs folded into its job, parts and all", async () => {
  const files = ["trace-1", "trace-2", "trace-2.part001"].map((n) => join(dir, `${n}.jsonl`));
  files.forEach((f, i) => writeFileSync(f, line(pair(`p${i}`))));
  const job = join(dir, "seal-job.json");
  writeFileSync(job, JSON.stringify({ dataDir: dir, logFile: files[0], logDir: dir, readDirs: [dir], noCompress: false, fresh: false, noAutoMerge: true, sids: [], extraFiles: [files[1]] }));
  const run = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "__seal", job], { env: { ...process.env, CCTRACE_DATA_DIR: dir }, stdout: "ignore", stderr: "ignore" });
  await run.exited;
  expect(readdirSync(dir).filter((f) => f.startsWith("trace-")).sort()).toEqual(["trace-1.jsonl.zst", "trace-2.jsonl.zst", "trace-2.part001.jsonl.zst"]);
});
