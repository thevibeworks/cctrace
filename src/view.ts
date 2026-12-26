import { existsSync, statSync, writeFileSync, openSync, readSync, closeSync } from "fs";
import { join, basename, dirname, relative, resolve } from "path";
import { renderSnapshot, verifySnapshot, type PageMeta } from "./ui";
import { readTracePairs, traceLines, tracePairs, listTraceEntries, partsOnce, runFiles, runDiskBytes, runKey, newestFirst, isPart, TAIL_BYTES, type TraceParseStats, type TraceDirArg, type ReadTraceOpts, type ReadTraceResult } from "./history";
import { createFold, type FoldOpts, type FoldResult } from "./fold";
import { traceFacts } from "./session-index";
import { createUnpacker } from "./pack";
import { categorizeUrl } from "./categorize";
import { projectPathOf } from "./store";
import { titleFor, mainSessionId } from "./title";
import { CCTRACE_VERSION } from "./version";
import { sliceWindow, pairEndMs } from "./replay";
import { extractSessionId } from "./summarize";
import { firstPromptOfPair } from "./session";
import { wireTables } from "./clients";
import type { TracePair } from "./types";

const WIRE = wireTables();

// `cctrace view <target>` — rebuild a snapshot .html from an existing trace,
// no proxy and no Claude spawn. Target is one of, tried in order:
//   - a path to a .jsonl trace file            -> render that file
//   - a Claude Code session id (or prefix)     -> merge every trace holding it
//   - a filename fragment of a trace in --dir  -> render the matching file
// Pure resolution + fs reads live here so cli.ts just prints and opens.

export interface ViewResult {
  pairs: TracePair[];
  htmlPath: string;
  /** Trace files that contributed pairs, basename only. */
  sources: string[];
  /** The same files as absolute paths — what select-to-purge rewrites. */
  sourcePaths: string[];
  matchedBy: "file" | "session" | "filename";
  /** Non-fatal problems worth telling the user about (damaged lines, ...). */
  warnings: string[];
  /** Set when the tail budget left older pairs behind: how many lines and
   * how many decoded bytes were skipped, so the caller can say so. */
  truncated?: { droppedLines: number; droppedBytes: number; keptBytes: number; olderFiles?: number };
  /** Decoded .jsonl bytes the sources hold for this view (every line seen
   * while streaming, budget or not) — the trace's real size, which an
   * archived source's file size understates 30-180x. */
  decodedBytes: number;
  /** Set when the read FOLDED instead of truncating (src/fold.ts): every
   * pair is here, some bodies are stubs. The counterpart of `truncated` —
   * the two are mutually exclusive by construction. */
  folded?: { superseded: number; budgeted: number; foldedBytes: number; keptBytes: number; olderFiles?: number };
}

export interface ViewOpts {
  /** Newest decoded bytes to keep (default TAIL_BYTES); Infinity = --full.
   * Ignored when foldBytes is set — a fold keeps every line. */
  tailBytes?: number;
  /** Render-fold the read: keep every pair, hold this many bytes of bodies
   * (src/fold.ts). What a page should ask for — see VIEW_BYTES. */
  foldBytes?: number;
  /** How much decoded trace a folded session merge will stream before it
   * stops and says so. Default SCAN_BYTES. */
  scanBytes?: number;
}

/** How much decoded trace a folded read streams before it stops. The fold
 * costs ~0.4 GB/s (measured: 3.5 GB in 8.7s), so this is the ceiling on
 * how long opening a session may take, not on how much of it is shown. */
export const SCAN_BYTES = 8 * 1024 * 1024 * 1024;

export class ViewError extends Error {}

/** Trace paths across the dir(s) — the store dir first, then a legacy
 * ./.cctrace when the caller passes one (docs/design/store.md). */
function listTraces(logDir: TraceDirArg): string[] {
  return listTraceEntries(logDir).map((e) => e.path);
}

const primaryDir = (logDir: TraceDirArg): string => (Array.isArray(logDir) ? logDir[0] ?? "." : logDir);
const describeDirs = (logDir: TraceDirArg): string => (Array.isArray(logDir) ? logDir.join(", ") : logDir);

export interface TraceInfo {
  path: string;
  base: string;
  size: number;
  mtimeMs: number;
}

/** The given files without the closed parts of a run that is itself among
 * them: opening the run opens those. */
function withoutParts(paths: string[]): string[] {
  const runs = new Set(paths.filter((p) => !isPart(p)).map(runKey));
  return paths.filter((p) => !isPart(p) || !runs.has(runKey(p)));
}

/** Every trace in the dir(s), newest first — the `cctrace view` picker. A
 * run in several parts is one trace, sized as a whole. */
export function listTraceInfos(logDir: TraceDirArg): TraceInfo[] {
  const paths = listTraces(logDir);
  const shown = new Set(withoutParts(paths));
  const out: TraceInfo[] = [];
  const partBytes = new Map<string, number>();
  for (const path of paths) {
    try {
      const st = statSync(path);
      if (shown.has(path)) out.push({ path, base: basename(path), size: st.size, mtimeMs: st.mtimeMs });
      else partBytes.set(runKey(path), (partBytes.get(runKey(path)) ?? 0) + st.size);
    } catch {
      // raced away between readdir and stat — skip
    }
  }
  for (const t of out) if (!isPart(t.path)) t.size += partBytes.get(runKey(t.path)) ?? 0;
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function htmlSibling(tracePath: string): string {
  return tracePath.replace(/\.jsonl(\.zst|\.gz)?$/, "") + ".html";
}

/**
 * Where a tombstone's trace actually lives NOW. A registry logFile stops
 * resolving for benign local reasons — `compress` renamed it to .zst/.gz,
 * a later run's auto-merge absorbed it into session-<sid8>.jsonl and
 * pruned the source, or `adopt` moved it into the store (storeDir: the
 * project's dir under <data-dir>/traces, tried last by the same names) —
 * so callers must not conclude "gone" from one stat. Returns the first
 * candidate that exists, or null when the trace truly isn't reachable here
 * (deleted, or written by another container/host and never adopted). To
 * resolve many runs, share one `partsOnce()` between the calls.
 */
export function findTraceCarrier(
  logFile: string,
  sessionId?: string,
  storeDir?: string,
  partsOf?: ReturnType<typeof partsOnce>,
): { path: string; bytes: number } | null {
  const forms = (stem: string) => [stem, `${stem}.zst`, `${stem}.gz`];
  const candidates: string[] = [];
  const dirs = [dirname(logFile)];
  if (storeDir && resolve(storeDir) !== resolve(dirname(logFile))) dirs.push(storeDir);
  const plain = basename(logFile).replace(/\.(zst|gz)$/, "");
  for (const dir of dirs) {
    candidates.push(...forms(join(dir, plain)));
    if (sessionId) candidates.push(...forms(join(dir, `session-${sessionId.slice(0, 8)}.jsonl`)));
  }
  for (const path of candidates) {
    try {
      const st = statSync(path);
      if (st.isFile()) return { path, bytes: runDiskBytes(path, partsOf) };
    } catch {}
  }
  return null;
}

export interface TracePeek {
  client?: string;
  sessionId?: string;
  prompt?: string;
}

/**
 * Bounded identity read for the picker — who/what a trace is, without
 * reading it. Plain .jsonl reads only its head bytes (a first line can be
 * megabytes, so the tail of the read is dropped as torn); compressed
 * archives decompress only when small. Registry entries are the primary
 * identity source (stamped at capture time, 0.25+); this is the fallback
 * for traces that predate them.
 */
export async function peekTrace(path: string, maxBytes = 8 << 20): Promise<TracePeek> {
  const out: TracePeek = {};
  let parsed = 0;
  let seen = 0;
  try {
    // Streamed head: the first lines of the decoded trace, stopped at the
    // byte bound — an archive decodes only that far.
    const unpacker = createUnpacker();
    for await (const line of traceLines(runFiles(path)[0]!)) {
      seen += line.length + 1;
      if (seen > maxBytes) break;
      if (!line.trim()) continue;
      // Telemetry/bootstrap pairs open most traces; the first real messages
      // pair can sit hundreds of cheap lines in, so the cap is generous —
      // the byte bound is what keeps this instant.
      if (++parsed > 400) break;
      let pair: TracePair;
      try { pair = unpacker.read(line); } catch { continue; }
      if (!out.client && pair.client) out.client = pair.client;
      if (!out.sessionId) out.sessionId = extractSessionId(pair, WIRE) || undefined;
      if (!out.prompt) {
        const p = firstPromptOfPair(pair);
        if (p) out.prompt = p.slice(0, 120);
      }
      if (out.client && out.sessionId && out.prompt) break;
    }
  } catch {
    // unreadable: identity stays empty
  }
  return out;
}

/**
 * `view --tail`: follow a live trace file like tail -f. The capture run
 * appends one JSON line per pair from its own process; this view server
 * polls the file (fs.watch is unreliable across bind mounts — the deva
 * reality this exists for: a sibling container shares the .jsonl but not
 * the capture's port) and hands every COMPLETE new line to onPairs. A
 * torn tail line (capture mid-write) stays buffered until its newline
 * arrives. When the run closes the file as a part and starts it again, the
 * part is read to its end first. Compressed archives can't grow — callers
 * reject them. Returns a stop() handle.
 */
export function followTrace(
  path: string,
  startOffset: number,
  onPairs: (pairs: TracePair[]) => void,
  intervalMs = 700,
): { stop: () => void } {
  // Reads from the top either way: a new line may refer to items that lines
  // before startOffset hold (src/pack.ts). Those are passed over, not parsed.
  let offset = 0;
  let ino = 0;
  let deliverFrom = startOffset;
  let torn: Buffer = Buffer.alloc(0);
  let unpacker = createUnpacker();
  let partsRead = runFiles(path).length;

  const restart = async () => {
    offset = 0;
    deliverFrom = 0;
    torn = Buffer.alloc(0);
    unpacker = createUnpacker();
    // Rewritten (purge) or closed as a part. The part holds what was written
    // after the last look; the server knows the pairs it already has.
    const parts = runFiles(path).slice(0, -1);
    for (const part of parts.slice(partsRead - 1)) for await (const pair of tracePairs(part)) onPairs([pair]);
    partsRead = parts.length + 1;
  };

  const readOn = (size: number) => {
    const buf = Buffer.alloc(Math.min(size - offset, FOLLOW_CHUNK));
    const fd = openSync(path, "r");
    let n = 0;
    try { n = readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
    let data: Buffer = torn.length ? Buffer.concat([torn, buf.subarray(0, n)]) : buf.subarray(0, n);
    let at = offset - torn.length;
    offset += n;
    const out: TracePair[] = [];
    for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10)) {
      const line = data.toString("utf8", 0, nl);
      data = data.subarray(nl + 1);
      at += nl + 1;
      if (at <= deliverFrom) { unpacker.skip(line); continue; }
      if (!line.trim()) continue;
      try {
        const pair = unpacker.read(line);
        if (pair && pair.request) out.push(pair);
      } catch { /* damaged line — skip, the file view already warns */ }
    }
    torn = Buffer.from(data);
    if (out.length) onPairs(out);
    return n > 0;
  };

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const tick = async () => {
    try {
      while (!stopped) {
        const st = statSync(path);
        if (st.size < offset || (ino && st.ino !== ino)) await restart();
        ino = st.ino;
        if (st.size <= offset || !readOn(st.size)) break;
        await Bun.sleep(0); // a long catch-up must not hold the server up
      }
    } catch { /* between two files, or gone: look again */ }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  void tick();
  return { stop: () => { stopped = true; clearTimeout(timer); } };
}

/** Most a follower reads in one go. */
const FOLLOW_CHUNK = 16 * 1024 * 1024;

/**
 * `--slice a..b`: narrow a trace to the pairs whose response completed
 * between the two named pairs' ends (inclusive) — the CLI face of the
 * UI's slice deep link (#/session/<key>/@a..b; copy the a..b part).
 * Throws ViewError on a malformed spec or unknown ids.
 */
export function applySlice(pairs: TracePair[], spec: string): TracePair[] {
  const m = /^(.+?)\.\.(.+)$/.exec(spec);
  if (!m) throw new ViewError(`--slice wants <pair-id>..<pair-id> (the @a..b from a slice deep link), got "${spec}"`);
  const pa = pairs.find((p) => p.id === m[1]);
  const pb = pairs.find((p) => p.id === m[2]);
  if (!pa || !pb) throw new ViewError(`--slice: pair id "${!pa ? m[1] : m[2]}" not found in this trace`);
  return sliceWindow(pairs, pairEndMs(pa), pairEndMs(pb));
}

function isSessionIdish(s: string): boolean {
  // Claude Code session ids are UUIDs; accept a hex/hyphen prefix of one.
  return /^[0-9a-fA-F][0-9a-fA-F-]{3,}$/.test(s);
}

/** Steps 0 and 1 of a target: "latest", or a path. A path cctrace itself
 * printed (`Log:`, the header copy value, CCTRACE_TRACE_FILE) names the plain
 * .jsonl, which goes to rest as .zst at exit, so a missing plain path tries
 * its archive forms first; one with a dir component that still doesn't
 * resolve becomes its basename fragment. */
function targetFile(target: string, logDir: TraceDirArg): { target: string; file?: string } {
  if (target === "latest") {
    const newest = listTraceInfos(logDir)[0];
    if (!newest) throw new ViewError(`no .jsonl traces in ${describeDirs(logDir)}`);
    target = newest.path;
  }
  if (!existsSync(target)) {
    const archived = [`${target}.zst`, `${target}.gz`].find((p) => existsSync(p) && statSync(p).isFile());
    if (archived) target = archived;
    else if (target.includes("/") && /\.jsonl(\.zst|\.gz)?$/.test(target)) target = basename(target).replace(/\.jsonl(\.zst|\.gz)?$/, "");
  }
  return existsSync(target) && statSync(target).isFile() ? { target, file: target } : { target };
}

/** Step 2: the traces that carry a session id (or prefix), newest first. */
async function sessionFiles(target: string, traces: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of newestFirst(traces)) {
    try { if ([...(await traceFacts(path)).sids].some((id) => id.startsWith(target))) files.push(path); } catch { /* unreadable */ }
  }
  return files;
}

/** Step 3: the one trace whose name holds the target. */
function namedFile(target: string, traces: string[], logDir: TraceDirArg): string {
  const named = (paths: string[]) => paths.filter((p) => basename(p).includes(target));
  const byRun = named(withoutParts(traces));
  const byName = byRun.length ? byRun : named(traces);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    throw new ViewError(
      `"${target}" matches ${byName.length} traces — be more specific:\n` +
        byName.map((p) => `  ${basename(p)}`).join("\n"),
    );
  }
  throw new ViewError(
    `no trace matches "${target}" in ${describeDirs(logDir)}\n` +
      `  recent traces:\n` +
      traces.slice(-6).map((p) => `  ${basename(p)}`).join("\n"),
  );
}

const noTraces = (target: string, logDir: TraceDirArg) =>
  new ViewError(`no .jsonl traces in ${describeDirs(logDir)} (and "${target}" is not a file)`);

/** The files behind a target, for a reader that streams them itself: every
 * part of one run, or every trace that carries a session (whose pairs the
 * caller then picks by `session`). The same targets resolveView takes. */
export async function resolveTraceFiles(arg: string, logDir: TraceDirArg): Promise<{ files: string[]; session?: string }> {
  const { target, file } = targetFile(arg, logDir);
  if (file) return { files: runFiles(file) };
  const traces = listTraces(logDir);
  if (!traces.length) throw noTraces(target, logDir);
  if (isSessionIdish(target)) {
    const files = await sessionFiles(target, traces);
    if (files.length) return { files: files.reverse(), session: target };
  }
  return { files: runFiles(namedFile(target, traces, logDir)) };
}

/**
 * Resolve a view target to the pairs to render and where the .html should go.
 * Does not write anything — see writeView. Throws ViewError with a helpful
 * message (including nearby traces) when nothing matches.
 */
/** The budget for a rendered DOCUMENT (`/view/<run-id>`): every kept byte
 * lands ~1:1 in one inline <script> the browser must hold as source and
 * parse. TAIL_BYTES (256 MB) is a sane budget for a streaming reader and an
 * insane one for a page — a real 708 MB session produced a 257 MB HTML that
 * no tab survives (2026-08-31). 32 MB keeps the page in a browser's
 * comfort zone; ?full=1 / ?bytes=N are the escape hatches. */
export const VIEW_BYTES = 32 * 1024 * 1024;

export async function resolveView(target: string, logDir: TraceDirArg, opts: ViewOpts = {}): Promise<ViewResult> {
  const tailBytes = opts.tailBytes ?? TAIL_BYTES;
  const foldBytes = opts.foldBytes;
  const scanBytes = opts.scanBytes ?? SCAN_BYTES;
  // A whole-run read. Folded, that is every pair with its bodies cut to the
  // page's budget; unfolded, the newest `tailBytes` of decoded lines.
  const readRun = async (path: string, stats: TraceParseStats) => {
    const files = runFiles(path);
    const own = { sources: [basename(path)], sourcePaths: [resolve(path)] };
    if (files.length > 1) {
      const across = foldBytes === undefined
        ? await readAcross(files.reverse(), { tailBytes, stats })
        : await foldAcross(files.reverse(), { bodyBytes: foldBytes, stats }, scanBytes);
      return across ?? { pairs: [], decodedBytes: 0, ...own };
    }
    if (foldBytes === undefined) {
      const read = await readTracePairs(path, { tailBytes, stats });
      return { pairs: read.pairs, truncated: truncationOf(read), decodedBytes: read.seenBytes, ...own };
    }
    const fold = createFold({ categorize: catFor(), wire: WIRE, bodyBytes: foldBytes, stats });
    await fold.addFile(path);
    const r = fold.finish();
    return { pairs: r.pairs, folded: foldingOf(r), decodedBytes: r.seenBytes, ...own };
  };
  // 0/1. "latest", or an explicit file path.
  const at = targetFile(target, logDir);
  target = at.target;
  if (at.file) {
    const stats: TraceParseStats = { torn: 0, invalid: 0 };
    const read = await readRun(target, stats);
    if (!read.pairs.length) throw new ViewError(`${target} has no trace pairs`);
    return { ...read, htmlPath: htmlSibling(resolve(target)), matchedBy: "file", warnings: damageWarnings(basename(target), stats) };
  }

  const traces = listTraces(logDir);
  if (!traces.length) {
    throw noTraces(target, logDir);
  }

  // 2. Session id (or prefix): merge every trace that carries it, deduped by
  //    pair id, timestamp-sorted — the same continuity a live --continue gets.
  //    This must run BEFORE filename matching: after a merge, the id is a
  //    substring of session-<id>.jsonl's own name, and matching that single
  //    file would silently drop every newer unmerged trace of the session.
  if (isSessionIdish(target)) {
    const filter = (p: TracePair) => extractSessionId(p, WIRE).startsWith(target);
    const files = await sessionFiles(target, traces);
    const read = foldBytes === undefined
      ? await readAcross(files, { needles: [target], filter, tailBytes })
      : await foldAcross(files, { needles: [target], filter, bodyBytes: foldBytes }, scanBytes);
    if (read) {
      const safe = target.replace(/[^0-9a-zA-Z-]/g, "").slice(0, 16);
      return { ...read, htmlPath: join(primaryDir(logDir), `session-${safe}.html`), matchedBy: "session", warnings: [] };
    }
    // nothing carried this id — fall through to the filename fragment
  }

  // 3. Filename fragment (e.g. a timestamp) — unambiguous single match wins.
  const path = namedFile(target, traces, logDir);
  const stats: TraceParseStats = { torn: 0, invalid: 0 };
  const read = await readRun(path, stats);
  if (!read.pairs.length) throw new ViewError(`${basename(path)} has no trace pairs`);
  return { ...read, htmlPath: htmlSibling(path), matchedBy: "filename", warnings: damageWarnings(basename(path), stats) };
}

const catFor = () => (url: string, client?: string) => categorizeUrl(url, client, WIRE);

function foldingOf(r: FoldResult, olderFiles = 0): ViewResult["folded"] {
  if (!r.superseded && !r.budgeted && !olderFiles) return undefined;
  return { superseded: r.superseded, budgeted: r.budgeted, foldedBytes: r.foldedBytes, keptBytes: r.keptBytes, olderFiles: olderFiles || undefined };
}

type FilesRead = Pick<ViewResult, "pairs" | "sources" | "sourcePaths" | "truncated" | "folded" | "decodedBytes">;

const byTimestamp = (a: TracePair, b: TracePair) => (a.request?.timestamp || 0) - (b.request?.timestamp || 0);

/**
 * The pairs of several trace files (a session's, or the parts of one run)
 * under one budget, newest file first: the newest turns are what a view
 * opens for, so it is the oldest files that fall off. Null when none of
 * them holds a pair to show.
 */
async function readAcross(files: string[], opts: ReadTraceOpts & { tailBytes: number }): Promise<FilesRead | null> {
  const pairs: TracePair[] = [];
  const seen = new Set<string>();
  const sources = new Set<string>();
  let remaining = opts.tailBytes;
  let droppedLines = 0, droppedBytes = 0, keptBytes = 0, olderFiles = 0, decodedBytes = 0;
  for (const path of files) {
    if (remaining <= 0) {
      // Budget spent on newer files: an older file's every line is older
      // than what was already left out — count it, don't read it.
      if (existsSync(path)) olderFiles++;
      continue;
    }
    let read: ReadTraceResult;
    try { read = await readTracePairs(path, { ...opts, tailBytes: remaining }); } catch { continue; }
    if (!read.pairs.length && !read.dropped) continue;
    // Once a file was cut, everything older is out too.
    remaining = read.dropped ? 0 : remaining - read.keptBytes;
    keptBytes += read.keptBytes;
    decodedBytes += read.seenBytes;
    droppedLines += read.dropped;
    droppedBytes += read.seenBytes - read.keptBytes;
    for (const pair of read.pairs) {
      if (pair.id && seen.has(pair.id)) continue;
      if (pair.id) seen.add(pair.id);
      pairs.push(pair);
      sources.add(resolve(path));
    }
  }
  if (!pairs.length) return null;
  return {
    pairs: pairs.sort(byTimestamp),
    sources: [...sources].map((p) => basename(p)),
    sourcePaths: [...sources],
    truncated: droppedLines || olderFiles ? { droppedLines, droppedBytes, keptBytes, olderFiles } : undefined,
    decodedBytes,
  };
}

/**
 * The same with ONE fold — every pair of every file, bodies budgeted
 * newest-first. Files are streamed newest first for exactly that reason:
 * when the budget runs out it is the OLDEST conversation that folds to
 * stubs, and what you opened stays whole.
 */
async function foldAcross(files: string[], opts: Omit<FoldOpts, "categorize" | "wire">, scanBytes: number): Promise<FilesRead | null> {
  const fold = createFold({ categorize: catFor(), wire: WIRE, ...opts });
  const sources = new Set<string>();
  let scanned = 0;
  let olderFiles = 0;
  for (const path of files) {
    if (scanned >= scanBytes) {
      // The scan ceiling is time, not room: everything older than what we
      // already read stays unread, and the notice says how many files.
      if (existsSync(path)) olderFiles++;
      continue;
    }
    let added: { lines: number; readBytes: number };
    try { added = await fold.addFile(path); } catch { continue; }
    scanned += added.readBytes;
    if (added.lines) sources.add(resolve(path));
  }
  const r = fold.finish();
  if (!r.pairs.length) return null;
  return {
    pairs: r.pairs.sort(byTimestamp),
    sources: [...sources].map((p) => basename(p)),
    sourcePaths: [...sources],
    folded: foldingOf(r, olderFiles),
    decodedBytes: r.seenBytes,
  };
}

/** The two sizes a page shows: the trace (decoded bytes) and, when the
 * sources are archives, what they occupy on disk. */
export function traceSizes(result: ViewResult): { traceBytes: number; traceDiskBytes?: number } {
  let disk = 0;
  for (const p of result.sourcePaths) { try { disk += statSync(p).size; } catch {} }
  // Plain sources: the file IS the trace (decodedBytes counts UTF-16 units,
  // an approximation). Archived sources: the decoded count is the trace.
  const archived = result.sourcePaths.some((p) => /\.(zst|gz)$/.test(p));
  if (!archived || result.decodedBytes <= 0) return { traceBytes: disk };
  return { traceBytes: result.decodedBytes, traceDiskBytes: disk };
}

function truncationOf(read: ReadTraceResult): ViewResult["truncated"] {
  return read.dropped ? { droppedLines: read.dropped, droppedBytes: read.seenBytes - read.keptBytes, keptBytes: read.keptBytes } : undefined;
}

/** The one-line notice for a budgeted view: what was left out and how to
 * get it. Empty when nothing was. */
export function truncationNotice(r: ViewResult): string {
  const mb = (n: number) => `${Math.max(1, Math.round(n / (1024 * 1024)))} MB`;
  if (r.folded) {
    // A fold left nothing out: it says what it put away, not what it lost.
    const f = r.folded;
    const parts: string[] = [];
    if (f.superseded) parts.push(`${f.superseded} superseded`);
    if (f.budgeted) parts.push(`${f.budgeted} over budget`);
    const older = f.olderFiles ? `; ${f.olderFiles} older trace file${f.olderFiles > 1 ? "s" : ""} not scanned` : "";
    return `all ${r.pairs.length} pairs — ${parts.join(" + ")} request bodies folded to stubs, ${mb(f.foldedBytes)} off the page${older} — --full embeds every byte`;
  }
  if (!r.truncated) return "";
  const t = r.truncated;
  const older = t.olderFiles ? `; ${t.olderFiles} older trace file${t.olderFiles > 1 ? "s" : ""} not scanned` : "";
  return `showing the newest ${r.pairs.length} pairs (${mb(t.keptBytes)} of ${mb(t.keptBytes + t.droppedBytes)} decoded; ${t.droppedLines} older lines left out${older}) — --full loads everything`;
}

function damageWarnings(file: string, stats: TraceParseStats): string[] {
  const out: string[] = [];
  if (stats.torn) out.push(`${file}: skipped ${stats.torn} torn line${stats.torn > 1 ? "s" : ""} (not valid JSON)`);
  if (stats.invalid) out.push(`${file}: skipped ${stats.invalid} broken pair${stats.invalid > 1 ? "s" : ""} (no request/url)`);
  return out;
}

/**
 * Resolve, render, self-check, and write the snapshot .html. A failed
 * self-check (embedded payload no longer round-trips) is reported as a
 * warning, not a throw — a partially usable snapshot beats none.
 */
export async function writeView(target: string, logDir: TraceDirArg, meta: PageMeta = {}, opts: { slice?: string; projectPath?: string; read?: ViewOpts } = {}): Promise<ViewResult> {
  const result = await resolveView(target, logDir, opts.read ?? {});
  if (opts.slice) result.pairs = applySlice(result.pairs, opts.slice);
  const traceFile = basename(result.sources[0] || target);
  // Same header identity a served view gets: the project the caller
  // resolved (store marker / cwd), else the log dir's parent when it's a
  // legacy ./.cctrace; the trace's project-relative path for the title's
  // click-to-copy — absolute when it lives outside the project (the store).
  const viewDir = resolve(primaryDir(logDir));
  const own = result.sourcePaths[0] ? projectPathOf(dirname(result.sourcePaths[0])) : null;
  const projectRoot = own ?? opts.projectPath ?? (basename(viewDir) === ".cctrace" ? dirname(viewDir) : viewDir);
  const rel = relative(projectRoot, join(viewDir, traceFile));
  const { traceBytes, traceDiskBytes } = traceSizes(result);
  const html = renderSnapshot(result.pairs, {
    traceBytes,
    traceDiskBytes,
    truncated: result.truncated,
    folded: result.folded,
    sessionTitle: titleFor(result.sourcePaths[0] ? dirname(result.sourcePaths[0]) : viewDir, mainSessionId(result.pairs), traceFile) || undefined,
    project: basename(projectRoot),
    projectPath: projectRoot,
    traceRelPath: rel && !rel.startsWith("..") ? rel : join(viewDir, traceFile),
    ...meta,
    traceFile,
    version: CCTRACE_VERSION,
  });
  const problem = verifySnapshot(html, result.pairs.length);
  if (problem) result.warnings.push(`snapshot self-check failed: ${problem}`);
  writeFileSync(result.htmlPath, html);
  return result;
}
