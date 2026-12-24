import { readdirSync, statSync, writeFileSync, appendFileSync, unlinkSync, existsSync, renameSync, rmSync, createReadStream, createWriteStream } from "fs";
import { join, basename, resolve } from "path";
import zlib, { gzipSync } from "zlib";
import { pipeline } from "stream/promises";
import { readTraceText, isTraceFile, parseTraceText, traceLines, runNameOf, type TraceParseStats } from "./history";
import { createPacker, rewriteLines } from "./pack";
import { decodeFacts, traceFacts } from "./session-index";
import { extractSessionId } from "./summarize";
import { wireTables } from "./clients";
import type { TracePair } from "./types";

const WIRE = wireTables();

// Storage housekeeping for the log dir, shared by the clean/merge/compress
// subcommands. Each operation is a pure-ish plan() (survey, no writes) plus an
// apply() (mutates, returns what it did) so the CLI can dry-run then confirm.
//
// Data-safety invariants every apply() upholds:
//   - never delete anything whose content isn't fully held elsewhere
//   - re-stat before every unlink — a live capture may have appended pairs
//     between plan and apply, and those exist nowhere else
//   - an output takes its name only while its inputs are unchanged (commit)
//   - never shrink an output: merge/compress union with an existing
//     session-*.jsonl / .gz instead of overwriting it

export interface FileEntry {
  path: string;
  name: string;
  size: number;
}

function entry(path: string): FileEntry {
  return { path, name: basename(path), size: statSync(path).size };
}

function ls(logDir: string): string[] {
  try {
    return readdirSync(logDir).map((f) => join(logDir, f));
  } catch {
    return [];
  }
}

export function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const u = ["KB", "MB", "GB"];
  let n = bytes / 1024, i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)} ${u[i]}`;
}

// Pair ids are `${Date.now()}_${per-run ordinal}`, so two runs can mint the
// same id. Keying on id + both timestamps still collapses true re-reads of
// one pair while distinct pairs that happen to share an id survive.
function pairKey(p: TracePair): string {
  return `${p.id || ""}|${p.request?.timestamp || 0}|${p.response?.timestamp || 0}`;
}

// tmp + rename so a torn write never leaves a half-written file where a later
// run (or this run's --prune) expects a complete one. The tmp name carries
// the pid: two runs exiting together in one dir must not truncate each
// other's in-flight write.
export const tmpNameFor = (path: string) => `${path}.${process.pid}.tmp`;

/** What a file was when we looked at it. */
export interface FileStamp {
  size: number;
  mtimeMs: number;
}

function stampOf(path: string): FileStamp | null {
  const st = statSync(path, { throwIfNoEntry: false });
  // Whole milliseconds: mounts of one store disagree below that.
  return st ? { size: st.size, mtimeMs: Math.floor(st.mtimeMs) } : null;
}

const sameStamp = (a: FileStamp | null, b: FileStamp | null): boolean =>
  a === b || (!!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs);

/**
 * Every file here has other writers: a run appends to it, another process
 * archives or purges it. What they did while we worked is in no output of
 * ours. So a finished `.tmp` takes the place of `path` only while every file
 * it was made from (null: there was none) is still what we read, checked
 * after all the slow work and right before the rename.
 */
function commit(tmp: string, path: string, madeFrom: [path: string, was: FileStamp | null][]): boolean {
  if (!madeFrom.every(([p, was]) => sameStamp(stampOf(p), was))) return false;
  renameSync(tmp, path);
  return true;
}

const discard = (tmp: string) => rmSync(tmp, { force: true });

/** A file that could not be written, and why. It is left as it was. */
export interface FailedFile {
  name: string;
  error: string;
}

const failure = (path: string, err: unknown): FailedFile =>
  ({ name: basename(path), error: err instanceof Error ? err.message : String(err) });

/**
 * Edit one trace in place: `edit` gets its lines and returns the ones to
 * keep, or null to leave the file alone. It keeps its own format (archives
 * stay archives), and a file left without lines is removed. "changed" means
 * someone else wrote to it meanwhile, and nothing was touched. Throws when it
 * cannot be read or written, and then nothing was touched either.
 */
export function editTrace(path: string, edit: (lines: string[]) => string[] | null): "rewritten" | "removed" | "kept" | "changed" {
  const was = stampOf(path);
  if (!was) return "changed";
  const lines = edit(readTraceText(path).split("\n"));
  if (!lines) return "kept";
  if (!lines.length) {
    if (!sameStamp(stampOf(path), was)) return "changed";
    unlinkSync(path);
    return "removed";
  }
  const out = lines.join("\n") + "\n";
  const tmp = tmpNameFor(path);
  try {
    writeFileSync(tmp, path.endsWith(".zst") ? zstd(out) : path.endsWith(".gz") ? gzipSync(out, { level: 9 }) : out);
    return commit(tmp, path, [[path, was]]) ? "rewritten" : "changed";
  } finally {
    discard(tmp); // gone already once it took its place
  }
}

/** Apply a planned edit to each file, sorted by how it went. */
export function editPlanned(files: FileEntry[], edit: (lines: string[]) => string[] | null): { rewritten: string[]; removed: string[]; skipped: string[]; failed: FailedFile[]; bytes: number } {
  const res = { rewritten: [] as string[], removed: [] as string[], skipped: [] as string[], failed: [] as FailedFile[], bytes: 0 };
  for (const f of files) {
    try {
      // Changed since the plan: replan rather than judge lines it never saw.
      const done = stampOf(f.path)?.size === f.size ? editTrace(f.path, edit) : "changed";
      if (done !== "rewritten" && done !== "removed") { res.skipped.push(f.name); continue; }
      res[done].push(f.name);
      res.bytes += Math.max(0, f.size - (stampOf(f.path)?.size ?? 0));
    } catch (err) { res.failed.push(failure(f.path, err)); }
  }
  return res;
}
/** A `.tmp` cctrace minted: `<trace>.jsonl[.zst|.gz][.<pid>].tmp` — the
 * only tmp names housekeeping may ever remove. */
export const isOurTmp = (name: string) => /\.jsonl(\.zst|\.gz)?(\.\d+)?\.tmp$/.test(name);

function serialize(pairs: TracePair[]): string {
  const packer = createPacker();
  return pairs.map((p) => packer.pack(p).text).join("\n") + "\n";
}

const byTimestamp = (a: TracePair, b: TracePair) => (a.request?.timestamp || 0) - (b.request?.timestamp || 0);

// ---- clean: drop regenerable .html snapshots and 0-byte aborted traces ----

export interface CleanPlan {
  htmls: FileEntry[];
  empties: FileEntry[];
  /** Orphaned `.tmp` files of an interrupted atomic write (merge/compress/
   * compact/purge write `<name>.tmp` then rename) — only when idle long
   * enough that no live housekeeping can still be writing them. */
  tmps: FileEntry[];
  /** .html files with no source trace left to rebuild from — never deleted. */
  kept: FileEntry[];
  bytes: number;
}

/** A `.tmp` younger than this may belong to a housekeeping step in flight. */
export const TMP_ORPHAN_MS = 60 * 60_000;

export function planClean(logDir: string, nowMs = Date.now()): CleanPlan {
  const htmls: FileEntry[] = [];
  const empties: FileEntry[] = [];
  const tmps: FileEntry[] = [];
  const kept: FileEntry[] = [];
  for (const path of ls(logDir)) {
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile()) continue;
    if (path.endsWith(".tmp")) {
      // Only names cctrace mints — a user's notes.tmp under --dir is theirs.
      if (isOurTmp(basename(path)) && nowMs - st.mtimeMs >= TMP_ORPHAN_MS) tmps.push({ path, name: basename(path), size: st.size });
    } else if (path.endsWith(".html")) {
      // "Regenerable" is checked, not assumed: an .html is only disposable
      // while a sibling .jsonl(.gz) exists for `cctrace view` to rebuild from.
      const stem = path.slice(0, -".html".length);
      const e = { path, name: basename(path), size: st.size };
      if (existsSync(stem + ".jsonl") || existsSync(stem + ".jsonl.zst") || existsSync(stem + ".jsonl.gz")) htmls.push(e);
      else kept.push(e);
    } else if (path.endsWith(".jsonl") && st.size === 0) {
      empties.push({ path, name: basename(path), size: 0 });
    }
  }
  const bytes = [...htmls, ...empties, ...tmps].reduce((s, f) => s + f.size, 0);
  return { htmls, empties, tmps, kept, bytes };
}

export function applyClean(plan: CleanPlan): { removed: string[]; skipped: string[]; bytes: number } {
  const removed: string[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  for (const f of plan.htmls) {
    try { unlinkSync(f.path); removed.push(f.name); bytes += f.size; } catch { skipped.push(f.name); }
  }
  for (const f of plan.tmps) {
    // Re-stat: a .tmp that changed since the plan is being written right now.
    try {
      if (statSync(f.path).size !== f.size) { skipped.push(f.name); continue; }
      unlinkSync(f.path);
      removed.push(f.name);
      bytes += f.size;
    } catch { /* already gone */ }
  }
  for (const f of plan.empties) {
    // Re-stat: a 0-byte file at plan time may be a live run's sink that has
    // since received pairs. (Deleting a still-empty live sink is harmless —
    // appendFileSync is path-based, so the run recreates it on next append.)
    try {
      if (statSync(f.path).size !== 0) { skipped.push(f.name); continue; }
      unlinkSync(f.path);
      removed.push(f.name);
    } catch { /* already gone */ }
  }
  return { removed, skipped, bytes };
}

// ---- merge: consolidate each session's pairs into one deduped .jsonl ----

export interface MergeSession {
  id: string;
  shortId: string;
  outName: string;
  outPath: string;
  sources: string[];
  pairCount: number;
  dupes: number;
  /** Pairs carried over from a previous merge's output (sources may be pruned). */
  existing: number;
  /** The `.zst` archive of this session as the plan saw it (size + mtime),
   * or null when there was none — the exit archive step may overwrite an
   * archive only while it is still exactly this one. */
  priorArchive: ArchiveStamp | null;
  pairs: TracePair[];
}

export interface MergePlan {
  sessions: MergeSession[];
  /** Pairs with no session id (OAuth/usage/telemetry), left in place. Under a
   * scoped plan only candidate files are parsed, so this counts those alone. */
  unattributable: number;
  /** Trace files that would be fully consumed by a merged output (prune-able). */
  subsumed: FileEntry[];
  /** Sessions left unmerged because an existing output couldn't be fully read
   * — writing over it could shrink it, the one thing merge must never do. */
  blocked: { outName: string; reason: string }[];
}

/** Progress event for the slow phases of merge — the CLI decides what to print. */
export interface MergeProgress {
  phase: "scan" | "read" | "write";
  name: string;
  bytes?: number;
  pairs?: number;
}

export interface MergeScope {
  /** Merge only these sessions (the exit auto-merge scopes to the run's own). */
  sessionIds?: Set<string>;
  /** Skip a session that lives in one file with no previously merged output —
   * there is nothing to consolidate, so leave its trace untouched. */
  fragmentedOnly?: boolean;
  /** Called before each slow step (file scan/parse) so a big merge stays
   * visible instead of looking stuck at exit. */
  onProgress?: (ev: MergeProgress) => void;
  /** Override of MERGE_MAX_SOURCE_BYTES (tests). */
  maxSourceBytes?: number;
}

/**
 * The most a session's sources may decode to, one of them or all together,
 * and still be unioned in memory.
 * merge holds a session's pairs as objects (measured ~3x the decoded
 * bytes as RSS), and a JS string cannot hold ~2 GB at all — a 199 MB
 * archive of a multi-GB trace killed the exit helper outright (2026-08-26,
 * no exception to catch: the process was gone). Above this a session is
 * BLOCKED with the reason, never attempted; its files stay as they are,
 * and every reader already follows a session across files.
 */
export const MERGE_MAX_SOURCE_BYTES = 1 << 30;

export async function planMerge(logDir: string, scope: MergeScope = {}): Promise<MergePlan> {
  const bySession = new Map<string, { pairs: Map<string, TracePair>; sources: Set<string>; dupes: number }>();
  const fileSessionPairs = new Map<string, { total: number; attributed: number; sids: Set<string> }>();
  const progress = scope.onProgress ?? (() => {});
  let unattributable = 0;
  const blocked: MergePlan["blocked"] = [];

  let sources = ls(logDir).filter((p) => isTraceFile(p) && !basename(p).startsWith("session-")); // our own output is an input below, never a source

  // Which sources matter is settled before any is held in memory, from the
  // session index (one streamed decode for a file it does not know yet): the
  // decoded size decides whether a file may be held at all, and a scoped plan
  // (the exit auto-merge) learns which files mention its sessions, so
  // unrelated traces are never JSON-parsed and fragmentedOnly can conclude
  // "nothing to consolidate" (the common fresh-single-file exit) right there.
  const wantIds = scope.sessionIds;
  const cap = scope.maxSourceBytes ?? MERGE_MAX_SOURCE_BYTES;
  const tooBig = new Map<string, string>(); // sid -> reason
  const hits = new Map<string, string[]>(); // source -> the wanted sessions in it
  const runs = new Map<string, Set<string>>(); // sid -> the runs it spans: parts of one run are one source
  const sizes = new Map<string, number>(); // source -> decoded bytes
  for (const path of sources) {
    try {
      const facts = await traceFacts(path, (bytes) => progress({ phase: "scan", name: basename(path), bytes }));
      sizes.set(path, facts.bytes);
      if (wantIds) hits.set(path, [...wantIds].filter((id) => facts.sids.has(id)));
    } catch { /* unreadable: not a source */ }
  }
  sources = [...sizes.keys()];
  if (wantIds) {
    for (const [path, wanted] of hits) {
      for (const id of wanted) runs.set(id, (runs.get(id) ?? new Set()).add(runNameOf(path)));
    }
    sources = sources.filter((path) => hits.get(path)!.length);
    if (scope.fragmentedOnly) {
      // A prior output makes a single-source session still worth merging
      // (the union grows it); its name starts with the sid's 8-hex prefix
      // whatever collision-extension the writer used.
      const names = ls(logDir).map((p) => basename(p));
      const priorFor = (sid: string) => names.some((n) => n.startsWith(`session-${sid.slice(0, 8)}`));
      const worth = new Set([...wantIds].filter((sid) => (runs.get(sid)?.size ?? 0) >= 2 || priorFor(sid)));
      sources = sources.filter((path) => hits.get(path)!.some((sid) => worth.has(sid)));
      if (!sources.length) return { sessions: [], unattributable: 0, subsumed: [], blocked };
    }
  }
  const fits: string[] = [];
  const together = new Map<string, number>(); // sid -> decoded bytes over all its sources
  for (const path of sources) {
    const bytes = sizes.get(path)!;
    for (const sid of hits.get(path) ?? []) together.set(sid, (together.get(sid) ?? 0) + bytes);
    if (bytes <= cap) { fits.push(path); continue; }
    const reason = `${basename(path)} decodes to ${human(bytes)} — over the ${human(cap)} in-memory union cap, left as is`;
    if (wantIds) { for (const sid of hits.get(path)!) tooBig.set(sid, reason); }
    else blocked.push({ outName: basename(path), reason });
  }
  for (const [sid, bytes] of together) {
    if (bytes > cap && !tooBig.has(sid)) tooBig.set(sid, `its traces decode to ${human(bytes)} together — over the ${human(cap)} in-memory union cap, left as is`);
  }
  for (const [sid, reason] of tooBig) blocked.push({ outName: `session-${sid.slice(0, 8)}.jsonl`, reason });
  // A file only blocked sessions mention has nothing to give: don't load it.
  sources = fits.filter((path) => !wantIds || hits.get(path)!.some((sid) => !tooBig.has(sid)));

  for (const path of sources) {
    let size = 0;
    try { size = statSync(path).size; } catch { /* report 0 */ }
    progress({ phase: "read", name: basename(path), bytes: size });
    let pairs: TracePair[];
    const damage: TraceParseStats = { torn: 0, invalid: 0 };
    try { pairs = parseTraceText(readTraceText(path), damage); } catch { continue; }
    const name = basename(path);
    const stat = { total: pairs.length, attributed: 0, sids: new Set<string>(), damaged: damage.torn + damage.invalid };
    for (const p of pairs) {
      const sid = extractSessionId(p, WIRE);
      if (!sid) { unattributable++; continue; }
      stat.attributed++;
      stat.sids.add(sid);
      let g = bySession.get(sid);
      if (!g) { g = { pairs: new Map(), sources: new Set(), dupes: 0 }; bySession.set(sid, g); }
      // Out of scope: the id still registers (output naming must dodge its
      // prefix, prune safety must see it) but its pairs are never held — a
      // scoped merge shouldn't carry every other session in the dir.
      if (scope.sessionIds && !scope.sessionIds.has(sid)) continue;
      g.sources.add(name);
      const key = pairKey(p);
      if (g.pairs.has(key)) g.dupes++;
      else g.pairs.set(key, p);
    }
    fileSessionPairs.set(name, stat);
  }

  // 8 hex chars of the id names the output; extend on the (unlikely) prefix
  // collision so two sessions can never claim — and clobber — the same file.
  const ids = [...bySession.keys()];
  const shortFor = (id: string): string => {
    let n = 8;
    while (n < id.length && ids.some((o) => o !== id && o.slice(0, n) === id.slice(0, n))) n++;
    return id.slice(0, n);
  };

  const sessions: MergeSession[] = [];
  for (const [id, g] of bySession) {
    if (scope.sessionIds && !scope.sessionIds.has(id)) continue;
    if (tooBig.has(id)) continue; // blocked above: one of its sources can't be held
    const shortId = shortFor(id);
    const outPath = join(logDir, `session-${shortId}.jsonl`);
    const priors = [outPath, `${outPath}.zst`, `${outPath}.gz`].filter(existsSync);
    if (scope.fragmentedOnly && new Set([...g.sources].map(runNameOf)).size < 2 && !priors.length) continue;
    // A previous merge's output is an INPUT: --prune may have deleted its
    // sources, so union with it — a re-run can only grow the merged file,
    // never shrink it back to whatever the current sources happen to hold.
    // A prior we can't fully read blocks the whole session: applyMerge would
    // replace outPath with only what we could see — merge must never shrink.
    let existing = 0;
    let priorDamage: string | null = null;
    for (const prev of priors) {
      let prevPairs: TracePair[];
      const pd: TraceParseStats = { torn: 0, invalid: 0 };
      try { prevPairs = parseTraceText(readTraceText(prev), pd); } catch { priorDamage = `${basename(prev)} is unreadable`; break; }
      if (pd.torn + pd.invalid > 0) { priorDamage = `${basename(prev)} holds ${pd.torn + pd.invalid} damaged line(s)`; break; }
      for (const p of prevPairs) {
        const key = pairKey(p);
        if (!g.pairs.has(key)) { g.pairs.set(key, p); existing++; }
      }
    }
    if (priorDamage) { blocked.push({ outName: `session-${shortId}.jsonl`, reason: priorDamage }); continue; }
    const pairs = [...g.pairs.values()].sort(byTimestamp);
    const priorArchive = stampOf(`${outPath}.zst`);
    sessions.push({
      id, shortId,
      outName: `session-${shortId}.jsonl`,
      outPath,
      sources: [...g.sources].sort(),
      pairCount: pairs.length,
      dupes: g.dupes,
      existing,
      priorArchive,
      pairs,
    });
  }
  sessions.sort((a, b) => (b.pairCount - a.pairCount));

  // A source is prune-able only if every one of its pairs lands in a session
  // this plan actually WRITES (nothing unique would be lost). Utility traces
  // never qualify — and under a scoped plan neither does a file holding a
  // session we're not merging: those pairs would exist in no output. A file
  // with damaged lines (torn tail from a killed run) never qualifies either:
  // the parser skipped those bytes, so no output holds them.
  const written = new Set(sessions.map((s) => s.id));
  const subsumed: FileEntry[] = [];
  for (const [name, stat] of fileSessionPairs) {
    if (stat.total > 0 && stat.damaged === 0 && stat.attributed === stat.total && [...stat.sids].every((id) => written.has(id))) {
      const path = join(logDir, name);
      try { subsumed.push(entry(path)); } catch { /* skip */ }
    }
  }
  return { sessions, unattributable, subsumed, blocked };
}

// Serialize + write pairs in bounded chunks: one giant join() of a multi-GB
// session doubled peak memory and stalled visibly; 8MB appends keep the write
// incremental. Still tmp + rename — a torn write never lands on the real name.
function writePairsAtomic(path: string, pairs: TracePair[]) {
  const tmp = tmpNameFor(path);
  try {
    writeFileSync(tmp, "");
    const CHUNK = 8 * 1024 * 1024;
    const packer = createPacker();
    let buf: string[] = [];
    let len = 0;
    for (const p of pairs) {
      const line = packer.pack(p).text + "\n";
      buf.push(line);
      len += line.length;
      if (len >= CHUNK) {
        appendFileSync(tmp, buf.join(""));
        buf = [];
        len = 0;
      }
    }
    if (buf.length) appendFileSync(tmp, buf.join(""));
    renameSync(tmp, path);
  } finally {
    discard(tmp); // a full disk must not keep half a session
  }
}

export function applyMerge(plan: MergePlan, opts: { prune: boolean; onProgress?: (ev: MergeProgress) => void }): { written: string[]; pruned: string[]; skipped: string[]; bytes: number } {
  const written: string[] = [];
  for (const s of plan.sessions) {
    opts.onProgress?.({ phase: "write", name: s.outName, pairs: s.pairCount });
    writePairsAtomic(s.outPath, s.pairs);
    written.push(s.outName);
  }
  const pruned: string[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  if (opts.prune) {
    const outputs = new Set(plan.sessions.map((s) => s.outName));
    for (const f of plan.subsumed) {
      if (outputs.has(f.name)) continue; // never delete a file we just wrote
      // Re-stat: a live capture may have appended pairs since the plan read
      // this file — those are in no merged output, so the file must survive.
      try {
        if (statSync(f.path).size !== f.size) { skipped.push(f.name); continue; }
        unlinkSync(f.path);
        pruned.push(f.name);
        bytes += f.size;
      } catch { /* already gone */ }
    }
  }
  return { written, pruned, skipped, bytes };
}

// ---- compress: zstd archive .jsonl traces ----
//
// Codec: zstd, shipped inside the runtime (and thus the compiled binary) —
// no external dependency, nothing to fall back from. Traces are dominated
// by re-sent conversation prefixes: long-range redundancy far beyond gzip's
// 32KB window, one request body apart. So the WINDOW is what matters, not
// the search effort. Measured on a real 119MB session trace (2026-08-18):
// level 3 default window 33x; level 9 with a 128MB window (windowLog 27,
// the largest a default decoder accepts) 87x at ~1GB/s; level 19 the same
// 87x at 53MB/s. Streaming file-to-file keeps a multi-GB trace at ~250MB
// RSS. The in-memory path (unions, rewrites) uses the same params. Legacy
// .jsonl.gz archives written by older versions stay readable everywhere and
// are upgraded to .zst here.

const ZSTD_PARAMS = {
  [zlib.constants.ZSTD_c_compressionLevel]: 9,
  [zlib.constants.ZSTD_c_windowLog]: 27,
  // Repeated screenshots can evict nearby matches from the level-9 tables.
  [zlib.constants.ZSTD_c_enableLongDistanceMatching]: 1,
  [zlib.constants.ZSTD_c_checksumFlag]: 1, // 4 bytes/frame: on-disk corruption is detected by every reader
};

/** In-memory zstd with the store's params — for rewrites (unions, purge,
 * compact) that already hold the whole trace as pairs. */
export const zstd = (data: Uint8Array | string): Buffer =>
  zlib.zstdCompressSync(typeof data === "string" ? Buffer.from(data) : data, { params: ZSTD_PARAMS });

/** Stream-compress `from` into `tmp`. The caller proves what it holds, puts
 * it in place, and removes it when either fails. Returns compressed bytes. */
export async function zstdFile(from: string, tmp: string): Promise<number> {
  await pipeline(
    createReadStream(from, { highWaterMark: 1 << 20 }),
    zlib.createZstdCompress({ params: ZSTD_PARAMS, chunkSize: 1 << 20 }),
    createWriteStream(tmp),
  );
  return statSync(tmp).size;
}

/** Decode `zstPath` end to end and count the bytes — the proof that lets an
 * archive's source be unlinked. Streaming, so it costs time, not memory. */
export async function zstdDecodedBytes(zstPath: string): Promise<number> {
  let n = 0;
  await pipeline(
    createReadStream(zstPath, { highWaterMark: 1 << 20 }),
    zlib.createZstdDecompress({ chunkSize: 1 << 20 }),
    async function* (src) { for await (const c of src) n += (c as Buffer).length; },
  );
  return n;
}

export interface CompressEntry extends FileEntry {
  mtimeMs: number;
}

export interface CompressPlan {
  files: CompressEntry[];
  /** Legacy .jsonl.gz archives to re-encode as .zst (13-20x smaller). */
  upgrades: FileEntry[];
  bytes: number;
}

/** Plan archiving raw .jsonl traces + upgrading legacy .gz, age-filterable.
 * `exclude` (absolute paths) skips files a live run is writing — the
 * registry's heartbeat-fresh logFiles (`liveLogFiles` in store.ts). */
export function planCompress(logDir: string, nowMs: number, olderThanDays?: number, exclude: Set<string> = new Set()): CompressPlan {
  const files: CompressEntry[] = [];
  const upgrades: FileEntry[] = [];
  for (const path of ls(logDir)) {
    if (exclude.has(resolve(path))) continue;
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile() || st.size === 0) continue;
    if (path.endsWith(".jsonl.gz")) {
      // Legacy archive: re-encode regardless of age — it's already cold data.
      upgrades.push({ path, name: basename(path), size: st.size });
      continue;
    }
    if (!path.endsWith(".jsonl")) continue; // .jsonl.zst already archived
    if (olderThanDays != null && nowMs - st.mtimeMs < olderThanDays * 86400_000) continue;
    files.push({ path, name: basename(path), size: st.size, mtimeMs: st.mtimeMs });
  }
  files.sort((a, b) => b.size - a.size);
  return { files, upgrades, bytes: files.reduce((s, f) => s + f.size, 0) };
}

/**
 * Archive to `<name>.jsonl.zst`. If an archive already exists (the trace file
 * was recreated after an earlier compress, or a legacy .gz holds pairs),
 * union with it instead of overwriting — an archive never loses pairs.
 */
export interface CompressResult {
  archived: { name: string; before: number; after: number }[];
  /** Left as they were: changed since the plan, or holding damaged lines. */
  skipped: string[];
  failed: FailedFile[];
  before: number;
  after: number;
}

/** What the merge plan saw of a prior archive — the proof that the plain
 * file written after it is a superset of THAT archive and no other. */
export type ArchiveStamp = FileStamp;

export interface CompressOpts {
  keepJsonl: boolean;
  /** The archive at `<file>.zst` is known to hold a SUBSET of the file: the
   * exit auto-merge just wrote the file as a verified union of the archive
   * it saw at plan time — described by this stamp (null = the plan saw no
   * archive). Overwrite is allowed only while the archive on disk is still
   * that one (same size + mtime; absent when null); anything else falls
   * back to the parse-and-union path. Never set this for a file whose
   * relation to its archive is unknown. */
  supersedesArchive?: ArchiveStamp | null;
  onProgress?: (ev: { name: string; bytes: number }) => void;
}

/**
 * Archive to `<name>.jsonl.zst`. If an archive already exists (the trace file
 * was recreated after an earlier compress, or a legacy .gz holds pairs),
 * union with it instead of overwriting — an archive never loses pairs.
 * It is built and checked under a `.tmp` name: it has to decode back to the
 * source's exact byte count (verbatim path) or be made from parsed pairs
 * (union path — the parse is the check). Only then does it take its name,
 * and only then is the plain source unlinked.
 */
export async function applyCompress(plan: CompressPlan, opts: CompressOpts): Promise<CompressResult> {
  const archived: CompressResult["archived"] = [];
  const skipped: string[] = [];
  const failed: FailedFile[] = [];
  let before = 0, after = 0;
  const done = (f: FileEntry, size: number) => {
    archived.push({ name: f.name, before: f.size, after: size });
    before += f.size;
    after += size;
  };
  // Damage-aware, like merge's prune rule: a torn/invalid line in any input
  // means bytes no output would hold. Null, and the files stay as they are.
  const union = (paths: string[]): Buffer | null => {
    const damage: TraceParseStats = { torn: 0, invalid: 0 };
    const merged = new Map<string, TracePair>();
    for (const path of paths) for (const p of parseTraceText(readTraceText(path), damage)) merged.set(pairKey(p), p);
    return damage.torn + damage.invalid > 0 ? null : zstd(serialize([...merged.values()].sort(byTimestamp)));
  };

  for (const f of plan.files) {
    const outPath = `${f.path}.zst`;
    const legacyGz = `${f.path}.gz`;
    const tmp = tmpNameFor(outPath);
    try {
      // Skip anything that changed since the plan (a live capture).
      const plain = stampOf(f.path), prior = stampOf(outPath), gz = stampOf(legacyGz);
      if (plain?.size !== f.size) { skipped.push(f.name); continue; }
      opts.onProgress?.({ name: f.name, bytes: f.size });
      const supersedes = !!prior && !gz && !!opts.supersedesArchive && sameStamp(prior, { ...opts.supersedesArchive, mtimeMs: Math.floor(opts.supersedesArchive.mtimeMs) });
      let outSize: number;
      if ((prior || gz) && !supersedes) {
        const out = union([...(prior ? [outPath] : []), ...(gz ? [legacyGz] : []), f.path]);
        if (!out) { skipped.push(f.name); continue; }
        writeFileSync(tmp, out);
        outSize = out.length;
      } else {
        // Verbatim bytes — archives stay exact — streamed, then decoded back
        // and counted. A count that differs is a pair that landed while we
        // streamed; the caller's retry gets it. It is the same proof as
        // zstdDecodedBytes, and the one decode every archive gets: what it
        // holds goes into the session index here.
        outSize = await zstdFile(f.path, tmp);
        if ((await decodeFacts(tmp, outPath)).bytes !== f.size) { skipped.push(f.name); continue; }
      }
      if (!commit(tmp, outPath, [[f.path, plain], [outPath, prior], [legacyGz, gz]])) { skipped.push(f.name); continue; }
      // The legacy .gz's pairs are now unioned into the .zst — drop it.
      if (gz) { try { unlinkSync(legacyGz); } catch { /* keep */ } }
      if (!opts.keepJsonl) {
        // Only unlink what we actually archived.
        try { if (sameStamp(stampOf(f.path), plain)) unlinkSync(f.path); } catch { /* keep */ }
      }
      done(f, outSize);
    } catch (err) { failed.push(failure(f.path, err)); }
    finally { discard(tmp); }
  }

  for (const f of plan.upgrades) {
    const outPath = f.path.replace(/\.gz$/, ".zst");
    const tmp = tmpNameFor(outPath);
    try {
      const gz = stampOf(f.path), prior = stampOf(outPath);
      if (!gz) continue; // a sibling .jsonl handled above already unioned + removed it
      if (gz.size !== f.size) { skipped.push(f.name); continue; }
      // Alone: the same lines, better codec.
      const out = prior ? union([outPath, f.path]) : zstd(readTraceText(f.path));
      if (!out) { skipped.push(f.name); continue; }
      writeFileSync(tmp, out);
      if (!commit(tmp, outPath, [[f.path, gz], [outPath, prior]])) { skipped.push(f.name); continue; }
      try { unlinkSync(f.path); } catch { /* keep */ }
      done(f, out.length);
    } catch (err) { failed.push(failure(f.path, err)); }
    finally { discard(tmp); }
  }

  return { archived, skipped, failed, before, after };
}

// ---- rest: a finished run's trace goes to .zst at exit ----
//
// Capture writes plain .jsonl (tail-able, torn-line recoverable); the
// compressed form is the REST state (docs/design/store.md). archiveTrace is
// applyCompress for one named file, and sweepStaleTraces catches what a
// killed run left plain: any .jsonl in the dir that no live run claims and
// that nobody has written for a while.

export async function archiveTrace(path: string, opts: { supersedesArchive?: ArchiveStamp | null; onProgress?: CompressOpts["onProgress"] } = {}): Promise<CompressResult> {
  let st;
  try { st = statSync(path); } catch { return { archived: [], skipped: [basename(path)], failed: [], before: 0, after: 0 }; }
  if (!path.endsWith(".jsonl") || st.size === 0) return { archived: [], skipped: [], failed: [], before: 0, after: 0 };
  const plan: CompressPlan = { files: [{ path, name: basename(path), size: st.size, mtimeMs: st.mtimeMs }], upgrades: [], bytes: st.size };
  return applyCompress(plan, { keepJsonl: false, supersedesArchive: opts.supersedesArchive, onProgress: opts.onProgress });
}

/** A day: static (-s) and legacy node runs don't register, so "no live
 * entry claims it" is not proof — a plain trace nobody wrote to for this
 * long is what a killed run leaves, not what an open session looks like. */
export const STALE_TRACE_IDLE_MS = 24 * 60 * 60_000;

/** A plain trace name cctrace itself mints — the only files the exit sweep
 * may touch (a `train.jsonl` under --dir is the user's). */
export const isMintedTrace = (name: string) => /^(trace|session)-.*\.jsonl$/.test(name);

/**
 * Plain .jsonl traces in `dir` that look abandoned: names cctrace minted,
 * not in `exclude` (this run's file, every live-registered logFile) and
 * idle longer than `idleMs`. Returned as a compress plan so the caller
 * applies it with the usual re-stat discipline.
 */
export function planStaleSweep(dir: string, exclude: Set<string>, nowMs = Date.now(), idleMs = STALE_TRACE_IDLE_MS): CompressPlan {
  const files: CompressEntry[] = [];
  for (const path of ls(dir)) {
    if (!isMintedTrace(basename(path)) || exclude.has(resolve(path))) continue;
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile() || st.size === 0 || nowMs - st.mtimeMs < idleMs) continue;
    files.push({ path, name: basename(path), size: st.size, mtimeMs: st.mtimeMs });
  }
  files.sort((a, b) => b.size - a.size);
  return { files, upgrades: [], bytes: files.reduce((s, f) => s + f.size, 0) };
}

/**
 * Unlink the orphaned `.tmp` files a killed housekeeping write left in
 * `dir` — cctrace-minted names only, idle >= TMP_ORPHAN_MS, re-stat'd
 * first (the rule `clean` applies). A seal helper killed mid-archive leaves
 * `<trace>.jsonl.zst.<pid>.tmp` (265 MB of one, measured); the next exit in
 * that dir picks it up. Returns the names removed.
 */
export function sweepOrphanTmps(dir: string, nowMs = Date.now()): string[] {
  const removed: string[] = [];
  for (const path of ls(dir)) {
    const name = basename(path);
    if (!name.endsWith(".tmp") || !isOurTmp(name)) continue;
    try {
      const st = statSync(path);
      if (!st.isFile() || nowMs - st.mtimeMs < TMP_ORPHAN_MS) continue;
      unlinkSync(path);
      removed.push(name);
    } catch { /* gone, or being written */ }
  }
  return removed;
}

// ---- purge: drop whole categories of pairs from saved traces ----
//
// Honesty note baked into the CLI output: on a real 375MB session trace,
// messages are 87% of the bytes (re-sent conversation context), telemetry 9%.
// Purging the default set (telemetry + count_tokens) removes ~45% of ROWS —
// less list noise, faster rendering — but frees only ~9% of DISK. The space
// tool is `cctrace compress` (63x); purge is the row/noise tool.

export interface PurgeFile extends FileEntry {
  /** Pairs that stay. */
  kept: number;
  /** Pairs to drop, tallied by category. */
  dropped: Record<string, number>;
  droppedCount: number;
  /** Raw .jsonl bytes the dropped lines occupy (pre-compression). */
  droppedBytes: number;
  /** Every pair matched the drop set — the whole file goes. */
  empty: boolean;
}

export interface PurgePlan {
  files: PurgeFile[];
  /** Not looked at: a run is recording them (basenames). */
  live: string[];
  dropped: Record<string, number>;
  droppedCount: number;
  droppedBytes: number;
  keptCount: number;
}

/**
 * Plan dropping pairs whose category is in `drop`. Works line-by-line so
 * kept lines survive byte-identical; a line that doesn't parse (torn tail
 * from a killed run) is never a purge target — purge only removes what it
 * can positively categorize. `recording` (absolute paths) is what a live run
 * is writing: a rewrite there could cost a call, so those files wait.
 */
export function planPurge(logDir: string, drop: Set<string>, categorize: (url: string, client?: string) => string, recording: Set<string> = new Set()): PurgePlan {
  const files: PurgeFile[] = [];
  const live: string[] = [];
  const totals: Record<string, number> = {};
  let droppedCount = 0, droppedBytes = 0, keptCount = 0;

  for (const path of ls(logDir)) {
    if (!isTraceFile(path)) continue;
    if (recording.has(resolve(path))) { live.push(basename(path)); continue; }
    let st;
    try { st = statSync(path); } catch { continue; }
    if (!st.isFile() || st.size === 0) continue;
    let text: string;
    try { text = readTraceText(path); } catch { continue; }

    const dropped: Record<string, number> = {};
    let kept = 0, dCount = 0, dBytes = 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const cat = lineCategory(line, categorize);
      if (cat !== null && drop.has(cat)) {
        dropped[cat] = (dropped[cat] || 0) + 1;
        dCount++;
        dBytes += line.length + 1;
      } else {
        kept++;
      }
    }
    if (dCount === 0) continue;
    files.push({
      path, name: basename(path), size: st.size,
      kept, dropped, droppedCount: dCount, droppedBytes: dBytes,
      empty: kept === 0,
    });
    for (const [c, n] of Object.entries(dropped)) totals[c] = (totals[c] || 0) + n;
    droppedCount += dCount;
    droppedBytes += dBytes;
    keptCount += kept;
  }

  files.sort((a, b) => b.droppedBytes - a.droppedBytes);
  return { files, live, dropped: totals, droppedCount, droppedBytes, keptCount };
}

/** Category of one trace line, or null when it isn't a categorizable pair. */
function lineCategory(line: string, categorize: (url: string, client?: string) => string): string | null {
  try { return categoryOf(JSON.parse(line), categorize); } catch { return null; }
}

function categoryOf(pair: TracePair, categorize: (url: string, client?: string) => string): string | null {
  const url = pair?.request?.url;
  if (typeof url !== "string") return null;
  return categorize(url, pair.client);
}

export function applyPurge(plan: PurgePlan, categorize: (url: string, client?: string) => string, drop: Set<string>) {
  return editPlanned(plan.files, (lines) => rewriteLines(lines, (pair) => (drop.has(categoryOf(pair, categorize) ?? "") ? null : pair)));
}

// ---- purge by pair id: the web UI's select-to-purge ----

export interface IdPurgeResult {
  /** Files rewritten without the purged pairs (basenames). */
  rewritten: string[];
  /** Files removed because nothing was left in them (basenames). */
  removed: string[];
  /** Files that could not be rewritten — unreadable, or changed mid-flight
   * by a writer we don't own (basenames). Their pairs stay on disk. */
  skipped: string[];
  droppedCount: number;
}

/**
 * Remove named pairs from trace files. The privacy tool behind the web UI's
 * select-to-purge — same discipline as applyPurge: atomic rewrites, archives
 * stay archives, unparseable (torn) lines are preserved untouched, a file
 * left empty is deleted. Files without any named pair are never rewritten.
 * A file that changes size between read and write (a live capture we don't
 * own appending) is skipped, not truncated — the caller reports it.
 */
export function purgePairsById(paths: string[], ids: Set<string>): IdPurgeResult {
  const rewritten: string[] = [];
  const removed: string[] = [];
  const skipped: string[] = [];
  let droppedCount = 0;
  for (const path of [...new Set(paths)]) {
    let dropped = 0;
    try {
      const done = editTrace(path, (lines) => {
        const kept = rewriteLines(lines, (pair) => {
          if (typeof pair?.id !== "string" || !ids.has(pair.id)) return pair;
          dropped++;
          return null;
        });
        return dropped ? kept : null;
      });
      if (done === "kept") continue;
      ({ rewritten, removed, changed: skipped })[done].push(basename(path));
      if (done !== "changed") droppedCount += dropped;
    } catch { skipped.push(basename(path)); }
  }
  return { rewritten, removed, skipped, droppedCount };
}
