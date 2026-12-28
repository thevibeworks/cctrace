import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerInstance, type InstanceInfo } from "../src/instances";
import { createServer } from "../src/server";
import { placesOf, sidMatches } from "../src/whereis";
import type { TracePair } from "../src/types";

// A session link names one session. The regression this file is about: a
// statusline printed port 9317 for every run, the port belonged to another
// project's run, and that page showed its own session as if it were the one.

const A = "a1b2c3d4-1111-4000-8000-000000000001", B = "a1b2c3d4-2222-4000-8000-000000000002", C = "c3a6e0f3-3333-4000-8000-000000000003";
const run = (over: Partial<InstanceInfo>): InstanceInfo => ({ id: "r", pid: 1, port: 9000, project: "p", projectPath: "/x/p", logFile: "/t/a.jsonl", mode: "mitm", startedAt: "2026-12-01T00:00:00Z", ...over });

describe("where a session is", () => {
  test("a prefix matches from the start, a masked id by its first 8, a stub of an id not at all", () => {
    expect(sidMatches(A, "a1b2c3d4")).toBe(true);
    expect(sidMatches(A, A.toUpperCase())).toBe(true);
    expect(sidMatches(A, "1111")).toBe(false);
    expect(sidMatches(A, "a1b")).toBe(false);
    expect(sidMatches("a1b2c3d4-****-****-****-************", A)).toBe(true);
    expect(sidMatches("a1b2c3d4-****-****-****-************", C)).toBe(false);
  });
  test("the run recording it now wins over a finished one; a viewer of it never counts", () => {
    const live = [run({ id: "viewer", sessionId: A, mode: "view" }), run({ id: "now", port: 9321, sessionId: A })];
    const past = [run({ id: "before", sessionId: A, endedAt: "2026-12-02T00:00:00Z" })];
    expect(placesOf("a1b2c3d4", live, past).map((p) => [p.id, p.kind, p.port])).toEqual([["now", "live", 9321]]);
    expect(placesOf("a1b2c3d4", [], past).map((p) => [p.id, p.kind])).toEqual([["before", "saved"]]);
  });
  test("of finished runs the newest answers, and any session a run carried finds it", () => {
    const past = [
      run({ id: "old", sessionId: A, endedAt: "2026-12-02T00:00:00Z" }),
      run({ id: "new", sessionId: C, sessions: [A, C], endedAt: "2026-12-05T00:00:00Z" }),
    ];
    expect(placesOf(A, [], past).map((p) => p.id)).toEqual(["new"]);
    expect(placesOf(C, [], past).map((p) => p.id)).toEqual(["new"]);
  });
  test("two sessions behind one prefix are two answers, not a pick", () => {
    const live = [run({ id: "a", sessionId: A }), run({ id: "b", sessionId: B })];
    expect(placesOf("a1b2c3d4", live, []).map((p) => p.sessionId).sort()).toEqual([B, A].sort());
    expect(placesOf("a1b2c3d4-1111", live, []).map((p) => p.id)).toEqual(["a"]);
  });
});

describe("/s/<session> goes to that session or says it cannot", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cctrace-where-"));
  const pairOf = (sid: string): TracePair => ({
    id: "p" + sid.slice(0, 4), request: { timestamp: 1, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { metadata: { user_id: JSON.stringify({ session_id: sid }) } } },
    response: { timestamp: 2, status: 200, headers: {} }, duration: 1, loggedAt: "2026-01-01T00:00:00.000Z",
  });
  const start = (id: string, project: string) => {
    const s = createServer({ port: 0, logDir: join(dataDir, "none"), noHistory: true, dataDir, instanceId: id });
    const reg = registerInstance(dataDir, run({ id, project, port: s.port, sessionId: undefined }));
    return { ...s, reg };
  };
  const mine = start("mine", "one"), other = start("other", "two");
  mine.ingest(pairOf(C));
  mine.reg.update({ sessionId: C });
  other.ingest(pairOf(A));
  other.reg.update({ sessionId: A });
  mkdirSync(join(dataDir, "instances"), { recursive: true });
  writeFileSync(join(dataDir, "instances", "done.json"), JSON.stringify(run({ id: "done", sessionId: "dddddddd-1", endedAt: new Date().toISOString() })));
  afterAll(() => { mine.stop(); other.stop(); mine.reg.unregister(); other.reg.unregister(); rmSync(dataDir, { recursive: true, force: true }); });

  const go = async (path: string) => (await fetch(`http://127.0.0.1:${mine.port}${path}`, { redirect: "manual" })).headers.get("location");
  test("its own session stays here; another live run's opens on that run's port", async () => {
    expect(await go("/s/c3a6e0f3")).toBe(`http://127.0.0.1:${mine.port}/trace#/session/c3a6e0f3`);
    expect(await go("/s/a1b2c3d4")).toBe(`http://127.0.0.1:${other.port}/trace#/session/a1b2c3d4`);
    expect(await go("/s/a1b2c3d4/agent-1")).toBe(`http://127.0.0.1:${other.port}/trace#/session/a1b2c3d4/agent-1`);
  });
  test("a finished run's opens its saved trace", async () => {
    expect(await go("/s/dddddddd")).toBe(`http://127.0.0.1:${mine.port}/view/done#/session/dddddddd`);
  });
  test("an unknown one ends on this page's own 'not here', never on another session", async () => {
    expect(await go("/s/eeeeeeee")).toBe(`http://127.0.0.1:${mine.port}/trace#/session/eeeeeeee`);
    expect(await (await fetch(`http://127.0.0.1:${mine.port}/api/where?sid=eeeeeeee`)).json()).toEqual([]);
    const here = await (await fetch(`http://127.0.0.1:${mine.port}/api/where?sid=c3a6e0f3`)).json() as any[];
    expect(here.map((p) => [p.id, p.self])).toEqual([["mine", true]]);
  });
});
