import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { createPriorLoader, findPair, isTraceFile, loadPriorPairs, readTracePairs, runFiles } from "../src/history";
import { createServer } from "../src/server";
import { decodeFacts, INDEX_NAME, sessionIdsIn, traceFacts } from "../src/session-index";
import { applyMerge, archiveTrace, planMerge, purgePairsById, zstd } from "../src/storage";
import { createTraceLog } from "../src/trace-log";
import { followTrace, findTraceCarrier, listTraceInfos, resolveView } from "../src/view";
import { extractSessionId } from "../src/summarize";
import { wireTables } from "../src/clients";
import type { TracePair } from "../src/types";

// Runs that last for days, and runs that spawn a hundred others (issue #123).

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cctrace-long-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const uuid = (n: number) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
const noise = (seed: number, bytes: number) => {
  let x = seed * 2654435761 % 4294967296 || 1;
  return Buffer.from(new Uint8Array(bytes).map(() => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return x & 255; })).toString("base64");
};
const pair = (id: string, sid: string, n: number, input: unknown[]): TracePair => ({
  id, client: "codex", duration: 1, loggedAt: "2026-12-24T00:00:00.000Z",
  request: { timestamp: n, method: "POST", url: "https://chatgpt.com/backend-api/codex/responses", headers: { "session-id": sid }, body: { model: "gpt-6", instructions: "Be brief. ".repeat(800), input } },
  response: { timestamp: n + 0.5, status: 200, headers: {}, bodyRaw: `data: reply ${n}` },
});
/** Each turn re-sends the history and adds one ~27 KB screenshot. */
const codexRun = (turns: number, sid = uuid(1), tag = "p") => {
  const history: unknown[] = [];
  return Array.from({ length: turns }, (_, n) => {
    history.push({ type: "message", role: "user", content: [{ type: "input_text", text: `step ${n}` }, { type: "input_image", image_url: `data:image/png;base64,${noise(n + 1, 20_000)}` }] });
    return pair(`${tag}${n}`, sid, n, [...history]);
  });
};
const traces = () => readdirSync(dir).filter(isTraceFile).sort();
const live = () => join(dir, "trace-X.jsonl");

describe("the trace a long run writes", () => {
  test("an image-heavy run grows with new content, not turns x history, and every pair reads back in full", async () => {
    const pairs = codexRun(60);
    const full = pairs.reduce((n, p) => n + JSON.stringify(p).length, 0);
    const fresh = JSON.stringify(pairs.at(-1)).length; // the last request holds everything once
    const log = createTraceLog(live());
    const sizes = pairs.map((p) => { log.append(p); return log.size(); });

    expect(full).toBeGreaterThan(25 * fresh);
    expect(log.size()).toBeLessThan(1.05 * fresh);
    // The last turn costs what it added, though it re-sent 59 screenshots.
    expect(sizes[59]! - sizes[58]!).toBeLessThan(1.1 * (sizes[2]! - sizes[1]!));
    for (const p of pairs) expect(JSON.stringify(await log.read(p.id))).toBe(JSON.stringify(p));
    expect((await readTracePairs(live(), { tailBytes: Infinity })).pairs).toEqual(pairs);
  });

  test("the file rolls at the cap; closed parts compress while the run goes on; nothing is lost or doubled", async () => {
    const pairs = codexRun(60);
    const sealing: Promise<unknown>[] = [];
    const log = createTraceLog(live(), { partBytes: 200_000, onPart: (part) => { sealing.push(archiveTrace(part)); } });
    for (const p of pairs) log.append(p);
    // Before, during and after the seal, every pair is there.
    for (const p of pairs) expect(await log.read(p.id)).toEqual(p);
    await Promise.all(sealing);
    for (const p of pairs) expect(await log.read(p.id)).toEqual(p);

    expect(sealing.length).toBeGreaterThan(1);
    expect(traces().filter((n) => n.endsWith(".jsonl"))).toEqual(["trace-X.jsonl"]);
    expect(runFiles(live()).map((f) => basename(f))).toEqual([...traces().filter((n) => n.includes(".part")), "trace-X.jsonl"]);
    expect(log.size()).toBe(traces().reduce((n, f) => n + statSync(join(dir, f)).size, 0));
    expect(log.fileOf("p0")).toBe(join(dir, "trace-X.part001.jsonl.zst"));
    expect(log.fileOf("p59")).toBe(live());

    // Each part reads on its own, so any reader holds one at a time.
    const byFile = await Promise.all(runFiles(live()).map(async (f) => (await readTracePairs(f, { tailBytes: Infinity })).pairs));
    expect(byFile.flat()).toEqual(pairs);
  });

  test("a history larger than a part is not written out again every turn", () => {
    const pairs = codexRun(50); // ends at ~1.3 MB of history
    const log = createTraceLog(live(), { partBytes: 50_000 });
    for (const p of pairs) log.append(p);
    expect(runFiles(live()).length).toBeGreaterThan(2);
    expect(log.size()).toBeLessThan(2 * JSON.stringify(pairs.at(-1)).length);
  });

  test("the live page folds bodies; a loaded original and the session export are the recorded pairs, from any part", async () => {
    const pairs = codexRun(32);
    const parts: string[] = [];
    const log = createTraceLog(live(), { partBytes: 60_000, onPart: (p) => { parts.push(p); } });
    const server = createServer({ port: 0, logDir: dir, logFile: live(), instanceId: "x", liveBodies: "folded", readPair: log.read, pairFile: log.fileOf });
    try {
      for (const p of structuredClone(pairs)) { log.append(p); server.ingest(p); }
      expect(parts.length).toBeGreaterThan(1);
      await archiveTrace(parts[0]!); // the rest are still plain
      const get = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`);
      const held = await (await get("/api/pairs")).json() as any[];
      expect(held.filter((p) => p.request.body._cctrace_stub).length).toBe(31);
      for (const n of [0, 12, 31]) expect(await (await get(`/api/pair/p${n}`)).json()).toEqual(pairs[n]!);
      const lines = (await (await get(`/api/session.jsonl?sid=${uuid(1)}`)).text()).trim().split("\n").map((l) => JSON.parse(l));
      expect(lines).toEqual(pairs);
    } finally { server.stop(); }
  });

  test("a line lost to a full disk takes nothing else with it", async () => {
    const pairs = codexRun(4);
    const log = createTraceLog(live());
    log.append(pairs[0]!);
    // pair 1 never reaches the file: its path is a directory for a moment
    const { renameSync, mkdirSync } = await import("fs");
    renameSync(live(), live() + ".away"); mkdirSync(live());
    expect(() => log.append(pairs[1]!)).toThrow();
    rmSync(live(), { recursive: true }); renameSync(live() + ".away", live());
    log.append(pairs[2]!);
    log.append(pairs[3]!);
    const stats = { torn: 0, invalid: 0 };
    expect((await readTracePairs(live(), { stats })).pairs).toEqual([pairs[0]!, pairs[2]!, pairs[3]!]);
    expect(stats).toEqual({ torn: 0, invalid: 0 });
  });

  test("a purge under a live run: the pair is gone, and later lines still read", async () => {
    const pairs = codexRun(6);
    const log = createTraceLog(live());
    for (const p of pairs.slice(0, 4)) log.append(p);
    expect(purgePairsById([live()], new Set(["p0", "p2"])).droppedCount).toBe(2);
    // The offsets are stale. Not found (the server then searches), never wrong.
    expect(await log.read("p3")).toBeNull();
    expect(await findPair(live(), "p3")).toEqual(pairs[3]!);
    for (const p of pairs.slice(4)) log.append(p);
    expect((await readTracePairs(live())).pairs).toEqual([pairs[1]!, pairs[3]!, pairs[4]!, pairs[5]!]);
    expect(await log.read("p5")).toEqual(pairs[5]!);
  });
});

describe("opening a run in parts", () => {
  const writeRun = async (turns = 30) => {
    const pairs = codexRun(turns);
    const parts: string[] = [];
    const log = createTraceLog(live(), { partBytes: 300_000, onPart: (p) => { parts.push(p); } });
    for (const p of pairs) log.append(p);
    for (const p of parts) await archiveTrace(p);
    return pairs;
  };

  test("by path, by name, as latest and by session: every pair, once, in order", async () => {
    const pairs = await writeRun();
    const ids = pairs.map((p) => p.id);
    for (const target of [live(), "trace-X", "latest", uuid(1).slice(0, 8)]) {
      const whole = await resolveView(target, dir, { tailBytes: Infinity });
      expect(whole.pairs).toEqual(pairs);
      const folded = await resolveView(target, dir, { foldBytes: 1_000_000 });
      expect(folded.pairs.map((p) => p.id)).toEqual(ids);
      expect(folded.pairs.at(-1)).toEqual(pairs.at(-1)!);
    }
    // A part named on purpose opens alone.
    const one = await resolveView("part001", dir, { tailBytes: Infinity });
    expect(one.pairs.length).toBeLessThan(pairs.length);
    expect(one.pairs).toEqual(pairs.slice(0, one.pairs.length));
  });

  test("the picker and the dashboard see one trace of the full size", async () => {
    await writeRun();
    const bytes = traces().reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    expect(listTraceInfos(dir).map((t) => [t.base, t.size])).toEqual([["trace-X.jsonl", bytes]]);
    expect(findTraceCarrier(live())).toEqual({ path: live(), bytes });
  });

  test("--tail keeps up across a roll", async () => {
    const pairs = codexRun(24);
    const log = createTraceLog(live(), { partBytes: 300_000 });
    for (const p of pairs.slice(0, 5)) log.append(p);
    const got = new Map<string, TracePair>();
    const h = followTrace(live(), statSync(live()).size, (ps) => { for (const p of ps) got.set(p.id, p); }, 5);
    for (const p of pairs.slice(5)) { log.append(p); await Bun.sleep(4); }
    for (let i = 0; i < 100 && got.size < 19; i++) await Bun.sleep(10);
    h.stop();
    expect(runFiles(live()).length).toBeGreaterThan(1);
    for (const p of pairs.slice(5)) expect(got.get(p.id)).toEqual(p);
  });

  test("the exit merge leaves one long run alone, and still joins it with another run", async () => {
    const pairs = await writeRun();
    const before = traces();
    const scope = { sessionIds: new Set([uuid(1)]), fragmentedOnly: true };
    expect((await planMerge(dir, scope)).sessions).toEqual([]);

    const later = pair("later", uuid(1), 99, [{ type: "message", role: "user", content: "resumed" }]);
    writeFileSync(join(dir, "trace-Y.jsonl"), JSON.stringify(later) + "\n");
    const plan = await planMerge(dir, scope);
    expect(plan.sessions[0]!.sources).toEqual([...before, "trace-Y.jsonl"].sort());
    applyMerge(plan, { prune: true });
    expect(traces()).toEqual([`session-${uuid(1).slice(0, 8)}.jsonl`]);
    const merged = join(dir, traces()[0]!);
    expect((await readTracePairs(merged, { tailBytes: Infinity })).pairs).toEqual([...pairs, later]);
    expect(statSync(merged).size).toBeLessThan(1.2 * JSON.stringify(pairs.at(-1)).length); // still packed

    // Many small parts are still one big session: the cap counts them together.
    rmSync(merged);
    await writeRun();
    writeFileSync(join(dir, "trace-Y.jsonl"), JSON.stringify(later) + "\n");
    const sizes = await Promise.all(traces().map(async (f) => (await traceFacts(join(dir, f))).bytes));
    const capped = await planMerge(dir, { ...scope, maxSourceBytes: Math.max(...sizes) });
    expect(capped.sessions).toEqual([]);
    expect(capped.blocked[0]!.reason).toMatch(/its traces decode to .* together/);
  });
});

describe("finding a session's earlier traces", () => {
  /** Files under `dir` this process has open right now (Linux). */
  const openReaders = () => readdirSync("/proc/self/fd").filter((fd) => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(dir) && isTraceFile(readlinkSync(`/proc/self/fd/${fd}`)); } catch { return false; }
  }).length;

  const archive = (name: string, pairs: TracePair[]) => writeFileSync(join(dir, name), zstd(pairs.map((p) => JSON.stringify(p)).join("\n") + "\n"));

  test("100 new session ids open at most one archive at a time, and none once the dir is indexed", async () => {
    for (let i = 0; i < 6; i++) archive(`trace-${i}.jsonl.zst`, codexRun(12, uuid(1000 + i), `a${i}-`));
    const server = createServer({ port: 0, logDir: dir, logFile: live(), instanceId: "x", liveBodies: "folded" });
    let most = 0;
    let seen = 0;
    const watch = setInterval(() => { if (existsSync("/proc/self/fd")) { const n = openReaders(); most = Math.max(most, n); if (n) seen++; } }, 0);
    try {
      for (let i = 0; i < 99; i++) server.ingest(pair(`n${i}`, uuid(i + 1), i, [{ type: "message", content: "hi" }]));
      server.ingest(pair("back", uuid(1003), 500, [{ type: "message", content: "hi again" }])); // one of them is known
      let held: TracePair[] = [];
      for (let i = 0; i < 200 && held.length < 112; i++) {
        await Bun.sleep(10);
        held = await (await fetch(`http://127.0.0.1:${server.port}/api/pairs`)).json() as TracePair[];
      }
      expect(held.filter((p) => p.prior).map((p) => p.prior)).toEqual(Array(12).fill("trace-3.jsonl.zst"));
      expect(held).toHaveLength(112);
      if (existsSync("/proc/self/fd")) { expect(seen).toBeGreaterThan(0); expect(most).toBe(1); }

      // From here on a new id is a lookup: not even a damaged archive is noticed.
      for (const f of traces()) {
        const st = statSync(join(dir, f));
        writeFileSync(join(dir, f), Buffer.alloc(st.size));
        utimesSync(join(dir, f), st.atime, st.mtime);
      }
      expect(await loadPriorPairs(dir, live(), new Set([uuid(7777)]))).toEqual([]);
      expect((await traceFacts(join(dir, "trace-3.jsonl.zst"))).sids).toEqual(new Set([uuid(1003)]));
    } finally { clearInterval(watch); server.stop(); }
  });

  test("ids that arrive during a pass share the next one, and each caller gets its own session", async () => {
    archive("trace-1.jsonl.zst", codexRun(3, uuid(1), "a"));
    archive("trace-2.jsonl.zst", codexRun(3, uuid(2), "b"));
    const load = createPriorLoader(dir, live());
    const [a, none, b, again] = await Promise.all([load(uuid(1)), load(uuid(9)), load(uuid(2)), load(uuid(1))]);
    expect(a!.map((p) => p.id)).toEqual(["a0", "a1", "a2"]);
    expect(b!.map((p) => p.id)).toEqual(["b0", "b1", "b2"]);
    expect(none).toEqual([]);
    expect(again).toEqual(a!);
  });

  test("a run never loads its own closed parts as history", async () => {
    const log = createTraceLog(live(), { partBytes: 100_000 });
    for (const p of codexRun(12)) log.append(p);
    expect(runFiles(live()).length).toBeGreaterThan(1);
    expect(await loadPriorPairs(dir, live(), new Set([uuid(1)]))).toEqual([]);
  });

  test("archiving writes the index entry, so the first question is already a lookup", async () => {
    writeFileSync(live(), codexRun(3).map((p) => JSON.stringify(p)).join("\n") + "\n");
    const bytes = statSync(live()).size;
    await archiveTrace(live());
    let decoded = 0;
    expect(await traceFacts(live() + ".zst", () => { decoded++; })).toEqual({ sids: new Set([uuid(1)]), bytes });
    expect(decoded).toBe(0);
  });

  test("the index follows the file: a trace still being written, rewritten, or gone", async () => {
    const f = join(dir, "trace-sibling.jsonl");
    writeFileSync(f, JSON.stringify(pair("1", uuid(1), 1, [])) + "\n" + JSON.stringify(pair("2", uuid(2), 2, [])).slice(0, 230)); // cut inside a line
    expect((await traceFacts(f)).sids.has(uuid(1))).toBe(true);
    appendFileSync(f, JSON.stringify(pair("2", uuid(2), 2, [])).slice(230) + "\n");
    expect(await traceFacts(f)).toEqual({ sids: new Set([uuid(1), uuid(2)]), bytes: statSync(f).size });
    purgePairsById([f], new Set(["1"]));
    expect((await traceFacts(f)).sids).toEqual(new Set([uuid(2)]));
    // An index from another version, or none at all, only costs a decode.
    writeFileSync(join(dir, INDEX_NAME), "{not json");
    expect((await traceFacts(f)).sids).toEqual(new Set([uuid(2)]));
    rmSync(f);
    writeFileSync(join(dir, "trace-other.jsonl"), JSON.stringify(pair("3", uuid(3), 3, [])) + "\n");
    await decodeFacts(join(dir, "trace-other.jsonl"));
    expect(Object.keys(JSON.parse(readFileSync(join(dir, INDEX_NAME), "utf8")).files)).toEqual(["trace-other.jsonl"]);
  });

  test("the ids found in a raw line include the one the pair is attributed to, for every client", () => {
    const wire = wireTables();
    const base = pair("x", uuid(5), 1, []);
    const cases: TracePair[] = Object.entries(wire).map(([client, w]) => ({
      ...base, client,
      request: {
        ...base.request,
        headers: w.sessionHeader ? { [w.sessionHeader]: uuid(5) } : {},
        body: w.sessionBodyField ? { [w.sessionBodyField]: `session_${uuid(5)}` } : { metadata: { user_id: JSON.stringify({ device_id: "d", session_id: uuid(5) }) } },
      },
    }));
    cases.push({ ...base, client: "claude", request: { ...base.request, headers: {}, body: { metadata: { user_id: `user_d_account_a_session_${uuid(5)}` } } } });
    for (const p of cases) {
      const found = new Set<string>();
      sessionIdsIn(JSON.stringify(p), found);
      expect(extractSessionId(p, wire)).toBe(uuid(5));
      expect(found).toContain(uuid(5));
    }
  });
});

test("one pair out of a packed archive, with the items earlier lines hold", async () => {
  const pairs = codexRun(8);
  const log = createTraceLog(live());
  for (const p of pairs) log.append(p);
  await archiveTrace(live());
  expect(await findPair(live() + ".zst", "p7")).toEqual(pairs[7]!);
  expect(await findPair(live() + ".zst", "p")).toBeNull();
});
