import { readdirSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync, statSync, renameSync } from "fs";
import { join } from "path";
import http from "http";

// Live-instance registry: every live-mode run writes one JSON file under
// <dataDir>/instances/<pid>.json so concurrent cctrace sessions can find
// each other — `cctrace ps` on the CLI, /api/instances + the header switcher
// in the web UI.
//
// Liveness is judged by HEARTBEAT + PORT PROBE, never by pid. The registry
// dir is often shared across pid namespaces (containers sharing a $HOME
// volume while ports are shared via host networking), where a pid check is
// meaningless in both directions: a live instance in another namespace looks
// dead (and pre-0.10 readers GC'd — i.e. deleted — its registry file!), and
// a recycled pid makes a dead one look alive. What an entry actually promises
// is its URL, so the URL is what gets verified:
//   - a live instance rewrites its file every HEARTBEAT_MS; a fresh mtime is
//     accepted as alive without any probing (the cheap common path)
//   - a stale file gets its port probed (/api/self, matched by the unique
//     per-run id) — only a definitive "dead" (connection refused, or another
//     run answering on that port) deletes the file; inconclusive probes hide
//     the entry but leave the file for the next reader
// The heartbeat also self-heals vandalism: if some reader wrongly deletes a
// live entry, it reappears within HEARTBEAT_MS.

export interface InstanceInfo {
  /** Unique per-run token — identity across pid namespaces (0.10+). */
  id?: string;
  pid: number;
  port: number;
  project: string;
  projectPath: string;
  logFile: string;
  mode: string;
  startedAt: string; // ISO
  sessionId?: string;
  /** Every session id this run carried, oldest first: /clear and a nested
   * `claude -p` start new ones, and a link to any of them must find the run. */
  sessions?: string[];
  /** Whose quota it spends: a key off its newest model call (account.ts). */
  account?: string;
  /** What each account paid, when the run changed accounts on the way. */
  spend?: Record<string, { tokens: number; costUsd: number }>;
  /** What was left of that account's limits at the run's last reply. */
  quota?: { at: number; limits: Array<{ k: string; pct: number; resetsAt: number }> };
  /** The cctrace that recorded it. Absent = before 0.58. */
  version?: string;
  /** CLI being traced: claude | codex | grok. */
  client?: string;
  /** The human's first real prompt, stamped when it appears on the wire —
   * the trace's identity in pickers (a timestamp filename says nothing). */
  firstPrompt?: string;
  /**
   * Pid of the spawned client child. Informational only — pids are
   * namespace-local (another container's pid isn't addressable here), so
   * they identify/kill runs in YOUR namespace but must never feed liveness.
   */
  agentPid?: number;
  /** Set = this entry is a tombstone: a finished run, kept as the catalog
   * of past traces (project, client, trace file, session id, time range). */
  endedAt?: string; // ISO
  /** Exit stats (0.35+), stamped once when the run closes out — the
   * dashboard's row details without re-reading any trace. Absent on
   * older tombstones and on entries that died without an exit path. */
  pairs?: number;
  messages?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  /** The run at a glance, on live entries too (src/shape.ts). Absent = never
   * measured; "" = no model call. */
  shape?: string;
  performance?: import("./perf-run").RunPerformance;
}

export interface InstanceHandle {
  /** Merge fields into the registry entry (e.g. sessionId once known). */
  update(patch: Partial<InstanceInfo>): void;
  /** Merge fields that can wait for the next heartbeat to be written. */
  note(patch: Partial<InstanceInfo>): void;
  /** The entry as currently written — served at /api/self. */
  snapshot(): InstanceInfo;
  unregister(): void;
  /** Stop the heartbeat and leave a tombstone instead of deleting: the
   * finished run stays findable (cctrace view picker, future trace library).
   * Traces stay in-project; the registry only remembers where they are. */
  tombstone(): void;
}

// The UI port walk: first choice, then neighbors, then an OS-assigned port
// (server.ts). Also the sweep range for discovering live-but-unregistered
// instances — a pre-0.10 reader sharing the registry dir GC's entries whose
// pid it can't see, so the registry alone can't be trusted to be complete.
//
// 8722 spells TRAC on a phone keypad — memorable, IANA-unassigned, outside
// every OS ephemeral range, and no popular tool squats there (8080/8443/
// 8888/9090 are proxy-tool territory; the pre-0.36 default 9317 was merely
// "avoids Clash/mihomo", with no story). The walk is 100 wide (8722..8821):
// a fixed range is the whole port story — many concurrent runs across
// containers sharing localhost land on predictable neighbors, and the sweep
// (100 concurrent localhost probes, 800ms cap) stays instant. Env PORT /
// portless-style routing was dropped in 0.41 for the same reason.
export const DEFAULT_PORT = 8722;
export const PORT_WALK = 100;
export const SCAN_PORTS = Array.from({ length: PORT_WALK }, (_, i) => DEFAULT_PORT + i);

export const HEARTBEAT_MS = 30_000;
/** Older than this and the entry must prove itself via port probe. */
export const STALE_MS = HEARTBEAT_MS * 3;
/**
 * No heartbeat for this long AND an inconclusive probe -> junk. Needed where
 * closed ports hang instead of refusing (see probeInstance), or "dead" would
 * never fire and crashed entries would pile up forever. A live instance
 * can't be this stale: its heartbeat rewrites the file every HEARTBEAT_MS.
 */
export const ABANDONED_MS = 24 * 60 * 60 * 1000;
/** Tombstones older than this are pruned (at register time). */
export const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function instancesDir(dataDir: string): string {
  return join(dataDir, "instances");
}

export function registerInstance(
  dataDir: string,
  info: InstanceInfo,
  heartbeatMs: number = HEARTBEAT_MS,
): InstanceHandle {
  const dir = instancesDir(dataDir);
  // Keyed by run id, not pid: pids collide across the pid namespaces that
  // share this registry, and colliding runs would overwrite each other.
  const file = join(dir, `${info.id ?? info.pid}.json`);
  let current: InstanceInfo = { ...info };
  const write = () => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
    } catch {
      // registry is best-effort — never take a capture down over it
    }
  };
  write();
  pruneTombstones(dataDir);
  const beat = setInterval(write, heartbeatMs);
  beat.unref?.();
  return {
    update(patch) {
      current = { ...current, ...patch };
      write();
    },
    note(patch) { current = { ...current, ...patch }; },
    snapshot: () => ({ ...current }),
    unregister() {
      clearInterval(beat);
      try {
        unlinkSync(file);
      } catch {
        // already gone
      }
    },
    tombstone() {
      clearInterval(beat);
      current = { ...current, endedAt: new Date().toISOString() };
      write();
    },
  };
}

/**
 * Merge a patch into a registry entry from ANOTHER process (the detached
 * seal helper), atomically. The live parent stopped its heartbeat and
 * tombstoned already; this only rewrites named fields (logFile, stats). No
 * entry / unreadable / torn = best-effort no-op, never throws.
 */
export function patchEntry(dataDir: string, runId: string, patch: Partial<InstanceInfo>): boolean {
  const file = join(instancesDir(dataDir), `${runId}.json`);
  let info: InstanceInfo;
  try { info = JSON.parse(readFileSync(file, "utf8")); } catch { return false; }
  const next = { ...info, ...patch };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    renameSync(tmp, file);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  }
}

/** Drop tombstones past their TTL. Best-effort, called at register time. */
function pruneTombstones(dataDir: string, now: number = Date.now()) {
  for (const e of readEntries(dataDir)) {
    if (!e.info.endedAt) continue;
    const ended = Date.parse(e.info.endedAt);
    if (isFinite(ended) && now - ended > TOMBSTONE_TTL_MS) {
      try { unlinkSync(e.file); } catch { /* raced — fine */ }
    }
  }
}

/**
 * Finished runs (tombstones), grouped project-first, newest first within.
 * The catalog behind the cross-project view picker: each entry names its
 * trace file by absolute path — re-stat before opening, a path from another
 * container/host may not resolve here (list as unopenable, never error).
 */
export function listPastRuns(dataDir: string): InstanceInfo[] {
  return readEntries(dataDir)
    .map((e) => e.info)
    .filter((i) => i.endedAt)
    .sort(byProjectThenTime);
}

/** Every parseable registry entry, live and tombstone alike — the identity
 * join for the view picker (client / session / first prompt per trace
 * file). Unverified by design: never use for liveness decisions. */
export function listAllRuns(dataDir: string, readOnly = false): InstanceInfo[] {
  return readEntries(dataDir, readOnly).map((e) => e.info);
}

interface RawEntry {
  info: InstanceInfo;
  file: string;
  mtimeMs: number;
}

/** Parseable entries with their file + mtime; unparseable files are deleted. */
function readEntries(dataDir: string, readOnly = false): RawEntry[] {
  const dir = instancesDir(dataDir);
  if (!existsSync(dir)) return [];
  const out: RawEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      const info = JSON.parse(readFileSync(file, "utf8")) as InstanceInfo;
      if (typeof info.pid !== "number" || typeof info.port !== "number") throw new Error("bad shape");
      out.push({ info, file, mtimeMs: statSync(file).mtimeMs });
    } catch {
      if (readOnly) continue;
      try {
        unlinkSync(file);
      } catch {
        // raced with its owner — fine
      }
    }
  }
  return out;
}

function byStart(a: InstanceInfo, b: InstanceInfo): number {
  // Entries of unknown age (port-sweep finds of old instances) sort last.
  if (!a.startedAt !== !b.startedAt) return a.startedAt ? -1 : 1;
  return String(a.startedAt).localeCompare(String(b.startedAt)) || a.port - b.port;
}

// User-facing listings group by project, newest first within — registry
// scan order is arbitrary and stops reading once several containers run
// concurrently. Unknown-age sweep finds sort last within their project.
function byProjectThenTime(a: InstanceInfo, b: InstanceInfo): number {
  const proj = String(a.projectPath || a.project).localeCompare(String(b.projectPath || b.project));
  if (proj) return proj;
  if (!a.startedAt !== !b.startedAt) return a.startedAt ? -1 : 1;
  return String(b.startedAt).localeCompare(String(a.startedAt)) || a.port - b.port;
}

/**
 * Every registered instance, oldest first, with NO liveness judgment beyond
 * dropping unparseable files. Debug/raw view — use listLiveInstances for
 * anything user-facing.
 */
export function listInstances(dataDir: string): InstanceInfo[] {
  return readEntries(dataDir)
    .map((e) => e.info)
    .sort(byStart);
}

export type ProbeVerdict = "alive" | "dead" | "unknown";
export type Probe = (info: InstanceInfo) => Promise<ProbeVerdict>;

/** What actually answers /api/self on a port. */
export type SelfProbe =
  | { kind: "self"; info: InstanceInfo } // a 0.10+ cctrace identified itself
  | { kind: "old" }                      // 404: a pre-0.10 cctrace, or any other web server
  | { kind: "other" }                    // something non-cctrace squats there
  | { kind: "closed" }                   // connection refused — nothing there
  | { kind: "silent" };                  // timeout etc. — inconclusive

/**
 * Ask the port itself what lives there. Only /api/self is probed — never an
 * old instance's /api/instances, whose handler GC's registry files as a side
 * effect. Timeouts are inconclusive, not death: some localhost setups
 * (container port forwarding) hang on closed ports instead of refusing.
 *
 * node:http, not fetch: fetch honors HTTP(S)_PROXY, and a traced session
 * always has those set — the probe must hit localhost directly.
 */
export function probeSelf(port: number): Promise<SelfProbe> {
  return new Promise((resolve) => {
    let done = false;
    const settle = (v: SelfProbe) => { if (!done) { done = true; resolve(v); } };
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/self", timeout: 800 },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { if (body.length < 16384) body += c; });
        res.on("end", () => {
          if (res.statusCode === 404) return settle({ kind: "old" });
          if (res.statusCode !== 200) return settle({ kind: "silent" });
          try {
            const info = JSON.parse(body) as InstanceInfo | null;
            if (info && typeof info === "object" && info.id) {
              return settle({ kind: "self", info: { ...info, port } });
            }
          } catch {
            // not JSON — fall through
          }
          settle({ kind: "other" });
        });
      },
    );
    req.on("timeout", () => { settle({ kind: "silent" }); req.destroy(); });
    req.on("error", (err) => {
      const s = `${(err as NodeJS.ErrnoException).code ?? ""} ${err.message}`;
      settle(/ECONNREFUSED|refused/i.test(s) ? { kind: "closed" } : { kind: "silent" });
    });
  });
}

/** Verdict on a specific registry entry: does ITS run still answer ITS port? */
export async function probeInstance(info: InstanceInfo): Promise<ProbeVerdict> {
  const r = await probeSelf(info.port);
  switch (r.kind) {
    case "self":
      // No id on the entry = written pre-0.10; any cctrace answering counts.
      return !info.id || r.info.id === info.id ? "alive" : "dead";
    case "old":
      // Every cctrace that writes an id also answers /api/self, so a 404 on
      // the port of an entry with one is some other server that took it over.
      return info.id ? "dead" : "alive";
    case "other":
    case "closed":
      return "dead";
    case "silent":
      return "unknown";
  }
}

export interface StopReply {
  ok: boolean;
  status?: number;
  /** The other side's message — its 403/501 reason, or why we never got one. */
  detail?: string;
}

/**
 * Ask the run that owns `port` to stop itself (the dashboard's stop button,
 * relayed by whichever server the page is loaded from — see server.ts).
 *
 * Addressed exactly like a liveness probe, and for the same reason: a pid
 * from a shared registry is meaningless here (other namespace, recycled
 * number), while the port + the run's unique id name one specific run. The
 * id travels in the body and the receiver compares it against its own, so a
 * stale row that now points at a recycled port cannot kill the newcomer.
 *
 * node:http, not fetch: a traced session has HTTP(S)_PROXY set and this must
 * hit localhost directly.
 */
export function requestStop(port: number, id: string, force = false, timeout = 3000): Promise<StopReply> {
  return new Promise((resolve) => {
    let done = false;
    const settle = (v: StopReply) => { if (!done) { done = true; resolve(v); } };
    const payload = JSON.stringify({ id, force });
    const req = http.request(
      {
        host: "127.0.0.1", port, path: "/api/shutdown", method: "POST", timeout,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { if (body.length < 4096) body += c; });
        res.on("end", () => {
          let detail = "";
          try { detail = (JSON.parse(body) as { error?: string }).error || ""; } catch { detail = body.slice(0, 200); }
          settle({ ok: res.statusCode === 200, status: res.statusCode, detail: detail || undefined });
        });
      },
    );
    req.on("timeout", () => { settle({ ok: false, detail: "no answer from that port" }); req.destroy(); });
    // A run that dies before writing the response is a SUCCESSFUL stop from
    // where we stand, but we can't tell that from a refused connection here
    // — the caller re-lists and the row is simply gone.
    req.on("error", (err) => settle({ ok: false, detail: err.message }));
    req.end(payload);
  });
}

export interface ListOptions {
  /** Liveness check for stale registry entries. */
  probe?: Probe;
  /**
   * Ports to sweep for live-but-unregistered instances (pass SCAN_PORTS).
   * Pre-0.10 readers sharing the registry dir delete entries whose pid they
   * can't see (other pid namespaces), so a missing file proves nothing — the
   * sweep synthesizes entries straight from each port's /api/self answer.
   * Default off: sweeping hits real localhost ports (tests must stay hermetic).
   */
  scanPorts?: number[];
  scan?: (port: number) => Promise<SelfProbe>;
  now?: number;
}

/**
 * Live instances, oldest first: heartbeat-fresh registry entries pass free,
 * stale ones must answer their port, and (with scanPorts) the port walk is
 * swept for instances the registry has lost. Definitively dead entries are
 * garbage-collected.
 */
export async function listLiveInstances(dataDir: string, opts: ListOptions = {}): Promise<InstanceInfo[]> {
  const { probe = probeInstance, scan = probeSelf, scanPorts = [], now = Date.now() } = opts;
  const out: InstanceInfo[] = [];
  await Promise.all(
    readEntries(dataDir).map(async ({ info, file, mtimeMs }) => {
      // Tombstones are the past-run catalog (listPastRuns), never live and
      // never subject to live GC — they'd always look abandoned here.
      if (info.endedAt) return;
      if (now - mtimeMs < STALE_MS) {
        out.push(info);
        return;
      }
      const verdict = await probe(info);
      if (verdict === "alive") {
        out.push(info);
      } else if (verdict === "dead" || now - mtimeMs > ABANDONED_MS) {
        try {
          unlinkSync(file);
        } catch {
          // raced — fine
        }
      }
      // recent "unknown": hide from this listing, keep the file for the next reader
    }),
  );
  const covered = new Set(out.map((i) => i.port));
  const seenIds = new Set(out.map((i) => i.id).filter(Boolean));
  await Promise.all(
    scanPorts.filter((p) => !covered.has(p)).map(async (port) => {
      const r = await scan(port);
      // Only what names itself. A 404 used to be listed as "an older cctrace",
      // and every web server in the range (a ccx on 8791) became a live run;
      // the cctrace that old (before 0.10) never served on these ports.
      if (r.kind === "self" && !seenIds.has(r.info.id)) out.push(r.info);
    }),
  );
  return out.sort(byProjectThenTime);
}
