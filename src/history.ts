import { readdirSync, readFileSync, statSync, createReadStream } from "fs";
import { join, basename, dirname, resolve } from "path";
import { gunzipSync, zstdDecompressSync, createGunzip, createZstdDecompress } from "zlib";
import { createUnpacker, lineSize } from "./pack";
import { traceFacts } from "./session-index";
import { extractSessionId } from "./summarize";
import { wireTables } from "./clients";
import type { TracePair } from "./types";

const WIRE = wireTables();

/** Read a trace file whole, transparently decompressing a `.zst`/`.gz`
 * archive — for the rewrite commands that hold a trace as pairs anyway
 * (merge/purge/compact). Readers use the streaming `readTracePairs` below.
 * The zstd side is node:zlib, the same codec that wrote the frame (our
 * streamed frames carry no content-size header). */
export function readTraceText(path: string): string {
  const buf = readFileSync(path);
  if (path.endsWith(".zst")) return zstdDecompressSync(buf).toString("utf8");
  if (path.endsWith(".gz")) return gunzipSync(buf).toString("utf8");
  return buf.toString("utf8");
}

// ---- streaming readers ----
//
// A trace is a log: multi-GB per session is normal, and at rest it is a
// single zstd frame that only decodes front to back. readTraceText holds
// the whole decoded file as one string — past ~2 GB that is not even
// representable (ERR_STRING_TOO_LONG), and well before that a `view` of a
// big trace was an OOM. Everything that opens traces for reading — view,
// continuity merges, the picker's peek — streams instead: decode chunk by
// chunk, split lines, keep only what the caller asked for. Readers that
// need "the trace" keep its NEWEST lines within a byte budget (it's a log —
// the latest is what you open for) and say how much they left behind.

/** Stream a trace file's lines — plain, .zst or .gz — never holding the
 * file. Break out early and the streams are torn down. `start` skips into a
 * plain file; `onBytes` hears the decoded size of each chunk; `name` is the
 * file's real name when `path` is still a `.tmp`. These are lines
 * as stored: to get pairs, pass every one of them through one unpacker
 * (src/pack.ts), or use tracePairs. */
export async function* traceLines(path: string, opts: { start?: number; name?: string; onBytes?: (n: number) => void } = {}): AsyncGenerator<string> {
  const src = createReadStream(path, { highWaterMark: 1 << 20, start: opts.start });
  const name = opts.name ?? path;
  const stream = name.endsWith(".zst")
    ? src.pipe(createZstdDecompress({ chunkSize: 1 << 20 }))
    : name.endsWith(".gz")
      ? src.pipe(createGunzip({ chunkSize: 1 << 20 }))
      : src;
  // pipe() does not forward read errors to the decoder — surface them.
  if (stream !== src) src.on("error", (err) => stream.destroy(err));
  // Cut on the newline BYTE and decode whole lines. One line can be 76 MB,
  // and appending each chunk to a string re-copied and re-searched it from
  // the start every megabyte.
  let parts: Buffer[] = [];
  const takeLine = () => {
    const line = (parts.length === 1 ? parts[0]! : Buffer.concat(parts)).toString("utf8");
    parts = [];
    return line;
  };
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      opts.onBytes?.(chunk.length);
      let from = 0;
      let nl: number;
      while ((nl = chunk.indexOf(10, from)) !== -1) {
        parts.push(chunk.subarray(from, nl));
        yield takeLine();
        from = nl + 1;
      }
      if (from < chunk.length) parts.push(chunk.subarray(from));
    }
    if (parts.length) yield takeLine();
  } finally {
    src.destroy();
    if (stream !== src) stream.destroy();
  }
}

/** One line as a pair, or null when it is damaged (counted in `stats`). */
function readPair(unpacker: ReturnType<typeof createUnpacker>, line: string, stats?: TraceParseStats): TracePair | null {
  if (!line.trim()) return null;
  let pair: unknown;
  try {
    pair = unpacker.read(line);
  } catch {
    if (stats) stats.torn++;
    return null;
  }
  if (isUsablePair(pair)) return pair;
  if (stats) stats.invalid++;
  return null;
}

/** Every usable pair of a trace, oldest first, one at a time. */
export async function* tracePairs(path: string, stats?: TraceParseStats, onBytes?: (n: number) => void): AsyncGenerator<TracePair> {
  const unpacker = createUnpacker();
  for await (const line of traceLines(path, { onBytes })) {
    const pair = readPair(unpacker, line, stats);
    if (pair) yield pair;
  }
}

/** One pair by id, or null. A pair id is a verbatim substring of its line,
 * so no other line is parsed. */
export async function findPair(path: string, id: string): Promise<TracePair | null> {
  const needle = JSON.stringify(id); // quoted, so no prefix collisions
  const unpacker = createUnpacker();
  for await (const line of traceLines(path)) {
    if (!line.includes(needle)) { unpacker.skip(line); continue; }
    const pair = readPair(unpacker, line);
    if (pair?.id === id) return pair;
  }
  return null;
}

/** Default byte budget of decoded trace lines a reader keeps: the newest
 * 256 MB, each line counted as if written in full (lineSize). A typical
 * session trace fits whole; a multi-GB one opens to its latest
 * quarter-gigabyte instead of not opening. */
export const TAIL_BYTES = 256 * 1024 * 1024;

export interface ReadTraceOpts {
  /** Only lines containing at least one of these substrings are considered
   * (a wire session id is always a verbatim substring of its pair's line). */
  needles?: string[];
  /** Keep only pairs this accepts (parsed before budgeting). */
  filter?: (pair: TracePair) => boolean;
  /** Keep the newest lines whose bytes fit; Infinity = all. Default TAIL_BYTES. */
  tailBytes?: number;
  stats?: TraceParseStats;
  /**
   * Called with each kept pair as it is parsed, BEFORE it is charged to the
   * budget. This is where a reader that folds (the live server's request-body
   * fold) does its work: setting it makes the read hold pairs, not lines, and
   * delays each pair's charge by one arrival — the request that supersedes a
   * body arrives next, so the ring charges what is still HELD instead of what
   * the line weighed.
   */
  onKeep?: (pair: TracePair) => void;
  /** The budget charge for a kept pair; default its raw line bytes. */
  weigh?: (pair: TracePair, bytes: number) => number;
  /** A pair the budget dropped from the head — the reader's cue to forget it. */
  onDrop?: (pair: TracePair) => void;
}

export interface ReadTraceResult {
  pairs: TracePair[];
  /** Lines that fit the budget but were dropped from the head by it. */
  dropped: number;
  /** Decoded bytes of the lines kept. */
  keptBytes: number;
  /** Decoded bytes of every candidate line seen (post-needle, pre-budget). */
  seenBytes: number;
}

/**
 * The usable pairs of a trace, streamed. Damaged lines are counted in
 * `stats` (over the lines that were parsed — with a budget, that is the
 * tail). Memory is bounded by the budget: raw lines ride in a ring, the
 * head falls off as the tail grows, and only the survivors are parsed.
 */
export async function readTracePairs(path: string, opts: ReadTraceOpts = {}): Promise<ReadTraceResult> {
  const budget = opts.tailBytes ?? TAIL_BYTES;
  const needles = opts.needles;
  const parseNow = !!(needles || opts.filter || opts.onKeep);
  // Raw lines ride the ring unparsed so the head can fall off the budget
  // without ever being parsed. A FILTERED read has already paid that parse
  // to decide — it keeps the object instead of the line, which both halves
  // the parsing and lowers the peak: the old ring re-parsed its survivors
  // at the end, holding strings and pairs at once. At 332 KB a line that
  // was most of a 2.4 GB read (issue #106). A read with onKeep keeps pairs
  // for the same reason: the hook folds them as they arrive, so the peak is
  // what the reader HOLDS, not what the tail weighed on disk.
  const unpacker = createUnpacker();
  const ring: (string | TracePair)[] = [];
  const lens: number[] = [];
  let head = 0;
  let keptBytes = 0;
  let seenBytes = 0;
  let dropped = 0;
  const keep = (held: string | TracePair, bytes: number) => {
    ring.push(held);
    const size = opts.weigh && typeof held !== "string" ? opts.weigh(held, bytes) : bytes;
    lens.push(size);
    keptBytes += size;
    while (keptBytes > budget && head < ring.length - 1) {
      keptBytes -= lens[head]!;
      const gone = ring[head]!;
      ring[head] = "";
      head++;
      dropped++;
      if (typeof gone === "string") unpacker.skip(gone);
      else opts.onDrop?.(gone);
    }
    if (head > 4096) { ring.splice(0, head); lens.splice(0, head); head = 0; }
  };
  // With onKeep the newest pair is held back one arrival: its successor is
  // what folds it, and only then is its charge the truth (see ReadTraceOpts).
  let pending: { pair: TracePair; bytes: number } | null = null;
  for await (const line of traceLines(path)) {
    if (!line.trim()) continue;
    if (needles && !needles.some((n) => line.includes(n))) { unpacker.skip(line); continue; }
    let held: string | TracePair = line;
    const bytes = lineSize(line);
    if (parseNow) {
      const pair = readPair(unpacker, line, opts.stats);
      if (!pair || (opts.filter && !opts.filter(pair))) continue;
      held = pair; // parsed once, kept parsed
    }
    seenBytes += bytes + 1; // + its newline
    if (opts.onKeep && typeof held !== "string") {
      opts.onKeep(held);
      if (pending) keep(pending.pair, pending.bytes);
      pending = { pair: held, bytes };
      continue;
    }
    keep(held, bytes);
  }
  if (pending) keep(pending.pair, pending.bytes);
  const pairs: TracePair[] = [];
  for (let i = head; i < ring.length; i++) {
    const held = ring[i]!;
    ring[i] = "";
    const pair = typeof held === "string" ? readPair(unpacker, held, opts.stats) : held;
    if (pair) pairs.push(pair);
  }
  return { pairs, dropped, keptBytes, seenBytes };
}

/** A trace file this run should consider: raw or archived .jsonl. */
export function isTraceFile(name: string): boolean {
  return name.endsWith(".jsonl") || name.endsWith(".jsonl.zst") || name.endsWith(".jsonl.gz");
}

// ---- the files of one run ----
//
// A run writes trace-<ts>.jsonl. A long one closes that file every so often
// (src/trace-log.ts), as trace-<ts>.part001.jsonl, .part002.jsonl and so on,
// each archived to .zst while the run goes on. The run keeps the one name it
// has always had; whoever opens it reads its parts first.

const TRACE_NAME = /^(.*?)(?:\.part(\d{3,}))?\.jsonl(?:\.zst|\.gz)?$/;

export const partPath = (trace: string, n: number): string => trace.replace(/\.jsonl$/, `.part${String(n).padStart(3, "0")}.jsonl`);

/** A closed part of a run, as opposed to the file the run is named by. */
export const isPart = (path: string): boolean => !!TRACE_NAME.exec(basename(path))?.[2];

/** The name a run's files share: `trace-<ts>`. */
export const runNameOf = (path: string): string => TRACE_NAME.exec(basename(path))?.[1] ?? basename(path);

/** The same with its dir: what makes two files one run. */
export const runKey = (path: string): string => join(resolve(dirname(path)), runNameOf(path));

const partNumber = (path: string): number => Number(TRACE_NAME.exec(basename(path))?.[2] ?? Infinity);

/** The closed parts in one dir, by run and part number. */
type RunParts = Map<string, Map<number, string>>;

function partsIn(dir: string): RunParts {
  const runs: RunParts = new Map();
  for (const { name, path } of listTraceEntries(dir)) {
    if (!isPart(name)) continue;
    const run = runNameOf(name), n = partNumber(name);
    const parts = runs.get(run) ?? new Map<number, string>();
    runs.set(run, parts);
    // Both forms exist for a moment while a part is archived; the plain one
    // is the original until it is gone.
    if (!parts.has(n) || name.endsWith(".jsonl")) parts.set(n, path);
  }
  return runs;
}

/** partsIn for one pass over many runs: lists each dir once. */
export function partsOnce(): typeof partsIn {
  const seen = new Map<string, RunParts>();
  return (dir) => {
    let runs = seen.get(dir);
    if (!runs) seen.set(dir, runs = partsIn(dir));
    return runs;
  };
}

/** Every file of the run `path` names, oldest first and `path` last. A part
 * names only itself. */
export function runFiles(path: string, partsOf = partsIn): string[] {
  const parts = isPart(path) ? undefined : partsOf(dirname(path)).get(runNameOf(path));
  return [...[...(parts ?? [])].sort(([a], [b]) => a - b).map(([, file]) => file), path];
}

/** What a run occupies on disk, all its files together. */
export function runDiskBytes(path: string, partsOf = partsIn): number {
  let bytes = 0;
  for (const file of runFiles(path, partsOf)) { try { bytes += statSync(file).size; } catch { /* raced away */ } }
  return bytes;
}

// Cross-run session continuity. Claude Code's --continue/--resume re-sends the
// whole conversation, so the session VIEW already reconstructs old turns — but
// their wire requests (usage, duration, links) live in earlier trace files.
// This module finds those pairs by exact session_id match and hands them to
// the live server / snapshot, marked pair.prior = "<source file>".

/** Parse a .jsonl trace, keeping pairs whose session_id is in wanted. Pure. */
export function scanTraceText(text: string, wanted: Set<string>): TracePair[] {
  return parseTraceText(text).filter((pair) => wanted.has(extractSessionId(pair, WIRE)));
}

/** Per-file damage tally from parseTraceText, for user-facing warnings. */
export interface TraceParseStats {
  /** Non-empty lines that were not valid JSON (torn tail from a killed run). */
  torn: number;
  /** Lines that parsed but are not a usable pair (no request object/url). */
  invalid: number;
}

/** A parsed line is renderable iff it carries a request with a url. */
function isUsablePair(p: unknown): p is TracePair {
  const r = (p as TracePair | null)?.request;
  return !!r && typeof r === "object" && typeof r.url === "string";
}

/**
 * All usable pairs of a .jsonl trace. Damaged lines — torn JSON from a killed
 * run, or structurally broken objects — are skipped, never rendered; pass
 * stats to count them so callers can warn instead of failing silently.
 */
export function parseTraceText(text: string, stats?: TraceParseStats): TracePair[] {
  const unpacker = createUnpacker();
  const out: TracePair[] = [];
  for (const line of text.split("\n")) {
    const pair = readPair(unpacker, line, stats);
    if (pair) out.push(pair);
  }
  return out;
}

/** One or more dirs to read traces from — the store dir first, then a
 * legacy ./.cctrace still holding traces (docs/design/store.md). */
export type TraceDirArg = string | string[];

/** Every trace file across the given dir(s), as {dir, name} — first dir
 * first, so a caller that wants "the primary dir" takes index 0. */
export function listTraceEntries(dirs: TraceDirArg): { dir: string; name: string; path: string }[] {
  const out: { dir: string; name: string; path: string }[] = [];
  for (const dir of Array.isArray(dirs) ? dirs : [dirs]) {
    let names: string[];
    try { names = readdirSync(dir).filter(isTraceFile); } catch { continue; }
    for (const name of names) out.push({ dir, name, path: join(dir, name) });
  }
  return out;
}

/** What a caller that folds as it reads hands the reader (see ReadTraceOpts). */
export interface PriorFoldHooks {
  onKeep?: (pair: TracePair) => void;
  weigh?: (pair: TracePair, bytes: number) => number;
  onDrop?: (pair: TracePair) => void;
}

/**
 * Read the pairs of the given sessions out of the prior traces in the dir(s).
 * The current run's own files are excluded, and a file the session index
 * says holds none of the sessions is not opened (src/session-index.ts).
 *
 * `hooks` lets a live server fold each pair as it lands instead of after the
 * whole tail is parsed — the difference between holding a session's raw
 * history and holding the page it renders as.
 */
export async function loadPriorPairs(logDir: TraceDirArg, excludeFile: string, sessionIds: Set<string>, tailBytes = TAIL_BYTES, hooks: PriorFoldHooks = {}): Promise<TracePair[]> {
  if (!sessionIds.size) return [];
  const out: TracePair[] = [];
  const seenIds = new Set<string>();
  const needles = [...sessionIds];
  // After a `merge`, a pair exists in both its trace-*.jsonl and the
  // session-*.jsonl output — deduped HERE, as the line is decided, so a
  // duplicate never reaches the fold hook or the budget either.
  const inSet = (p: TracePair) => {
    if (!sessionIds.has(extractSessionId(p, WIRE))) return false;
    if (!p.id) return true;
    if (seenIds.has(p.id)) return false;
    seenIds.add(p.id);
    return true;
  };
  // Newest file first with one shared budget: when a session's history is
  // bigger than we are willing to hold, it is the OLDEST turns that go.
  let remaining = tailBytes;
  for (const path of newestFirst(listTraceEntries(logDir).map((e) => e.path))) {
    if (runKey(path) === runKey(excludeFile)) continue;
    if (remaining <= 0) break;
    try {
      const { sids } = await traceFacts(path);
      if (!needles.some((id) => sids.has(id))) continue;
    } catch { continue; } // unreadable, or gone since the listing
    let read: ReadTraceResult;
    // A read that throws mid-file has already handed pairs to onKeep; give
    // them back through onDrop so a fold hook's budget does not keep them.
    const kept: TracePair[] = [];
    const onKeep = hooks.onKeep ? (p: TracePair) => { kept.push(p); hooks.onKeep!(p); } : undefined;
    try {
      read = await readTracePairs(path, { needles, filter: inSet, tailBytes: remaining, ...hooks, ...(onKeep ? { onKeep } : {}) });
    } catch {
      if (hooks.onDrop) for (const p of kept) hooks.onDrop(p);
      continue;
    }
    remaining -= read.keptBytes;
    for (const pair of read.pairs) {
      pair.prior = basename(path);
      out.push(pair);
    }
  }
  out.sort((a, b) => (a.request?.timestamp || 0) - (b.request?.timestamp || 0));
  return out;
}

/**
 * The live server's way to ask for prior pairs: one session at a time as ids
 * appear on the wire, one pass over the dir at a time however fast they do.
 * Ids that show up during a pass share the next one.
 */
export function createPriorLoader(logDir: TraceDirArg, excludeFile: string, hooks: PriorFoldHooks = {}): (sessionId: string) => Promise<TracePair[]> {
  let next: { ids: Set<string>; pairs: Promise<TracePair[]> } | null = null;
  let running: Promise<unknown> = Promise.resolve();
  return async (sessionId) => {
    if (!next) {
      const ids = new Set<string>();
      const pairs = running.then(() => {
        next = null; // later ids start a new pass
        return loadPriorPairs(logDir, excludeFile, ids, TAIL_BYTES, hooks);
      });
      running = pairs.catch(() => {});
      next = { ids, pairs };
    }
    next.ids.add(sessionId);
    return (await next.pairs).filter((p) => extractSessionId(p, WIRE) === sessionId);
  };
}

/**
 * Trace paths newest first. The files of one run go together and in the
 * run's own order: a part gets its mtime when it is archived, which can be
 * after the lines that followed it were written.
 */
export function newestFirst(paths: string[]): string[] {
  const mtime = (path: string) => { try { return statSync(path).mtimeMs; } catch { return -1; } }; // raced away: last
  const files = paths.map((path) => ({ path, run: runKey(path), part: partNumber(path) }));
  const written = new Map<string, number>();
  for (const f of files) written.set(f.run, Math.max(written.get(f.run) ?? -1, mtime(f.path)));
  const listed = [...written.keys()]; // written in the same instant: the caller's order
  return files
    .sort((a, b) => written.get(b.run)! - written.get(a.run)! || listed.indexOf(a.run) - listed.indexOf(b.run) || (a.part === b.part ? 0 : b.part - a.part))
    .map((f) => f.path);
}

/**
 * The most recent session id in logDir's newest prior trace — the best guess
 * for what `claude --continue` is about to resume. Files are tried newest
 * mtime first; within a file the LAST pair carrying a session id wins (a
 * file can hold several sessions). Wrong guesses are cheap: the caller
 * treats this as speculative and reconciles on the first live request.
 */
export async function newestPriorSessionId(logDir: TraceDirArg, excludeFile: string): Promise<{ sid: string; file: string } | null> {
  for (const path of newestFirst(listTraceEntries(logDir).map((e) => e.path))) {
    if (runKey(path) === runKey(excludeFile)) continue;
    // Only the file's tail is parsed: the newest few MB of lines, walked
    // backwards. A guess is speculative anyway — the first live request
    // confirms or evicts it.
    let read: ReadTraceResult;
    try {
      read = await readTracePairs(path, { tailBytes: 4 * 1024 * 1024 });
    } catch {
      continue;
    }
    for (let i = read.pairs.length - 1; i >= 0; i--) {
      const sid = extractSessionId(read.pairs[i], WIRE);
      if (sid) return { sid, file: basename(path) };
    }
  }
  return null;
}

/** Load explicitly named trace files (--with), all pairs, marked prior. */
export async function loadTraceFiles(paths: string[]): Promise<TracePair[]> {
  const out: TracePair[] = [];
  for (const p of paths) {
    let read: ReadTraceResult;
    try {
      read = await readTracePairs(p, { tailBytes: Infinity });
    } catch (err) {
      console.error(`[cctrace] --with ${p}: ${(err as Error).message}`);
      continue;
    }
    for (const pair of read.pairs) {
      pair.prior = basename(p);
      out.push(pair);
    }
  }
  out.sort((a, b) => (a.request?.timestamp || 0) - (b.request?.timestamp || 0));
  return out;
}
