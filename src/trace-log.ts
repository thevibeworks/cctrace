import { appendFileSync, closeSync, existsSync, openSync, read, renameSync, statSync, truncateSync } from "fs";
import { promisify } from "util";
import { findPair, partPath } from "./history";
import { createPacker, fillHoles, packedNeeds, restorePair, windowLimit, PACK_WINDOW_BYTES, type PackedLine, type Span } from "./pack";
import type { RunMeter } from "./perf-run";
import type { TracePair } from "./types";

/** The live file is closed around this size (windowLimit) and a new one
 * started, so a run that lasts for days is compressed as it goes. The size of
 * a packing window, because a part is one. */
export const PART_BYTES = PACK_WINDOW_BYTES;

/** Where one window's content is in the live file. */
interface Content { window: number; items: PackedLine["items"]; blobs: Span[] }

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

const readAt = promisify(read) as (fd: number, buf: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;

async function readSpan(fd: number, { start, bytes }: Span): Promise<string> {
  const buf = Buffer.allocUnsafe(bytes);
  let n = 0;
  while (n < bytes) {
    const { bytesRead } = await readAt(fd, buf, n, bytes - n, start + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return buf.toString("utf8", 0, n);
}

/** Values of consecutive items, in one read where the file has them side by
 * side (as it does all the items one line added). */
async function readItems(fd: number, spans: Span[], first: number, count: number, into: Map<number, unknown>): Promise<void> {
  for (let n = first; n < first + count;) {
    const { start } = spans[n]!;
    let last = n;
    const endOf = (i: number) => spans[i]!.start + spans[i]!.bytes;
    while (last + 1 < first + count && spans[last + 1]!.start === endOf(last) + 1) last++;
    for (const v of JSON.parse(`[${await readSpan(fd, { start, bytes: endOf(last) - start })}]`)) into.set(n++, v);
  }
}

/** The .jsonl a run writes. Small in-memory offsets into the file; request
 * bodies belong to disk. */
export function createTraceLog(path: string, opts: { meter?: RunMeter; partBytes?: number; onPart?: (part: string) => void } = {}) {
  const partBytes = opts.partBytes ?? PART_BYTES;
  const packer = createPacker();
  const parts: string[] = [];
  /** Which closed part a pair went to. */
  const closed = new Map<string, string>();
  // About the live file: where each pair is, where the content its lines
  // refer to is (by number, in one window), and where the file should end.
  let offsets = new Map<string, Span>();
  let content: Content = { window: -1, items: [], blobs: [] };
  let end = sizeOf(path);

  const forget = () => {
    offsets = new Map();
    content = { window: -1, items: [], blobs: [] };
    packer.reset();
  };

  /** Close the live file under a part name. The next append starts it anew. */
  const closePart = () => {
    const part = partPath(path, parts.length + 1);
    try { renameSync(path, part); } catch { return false; } // keep appending; try again next time
    parts.push(part);
    for (const id of offsets.keys()) closed.set(id, part);
    forget();
    try { opts.onPart?.(part); } catch { /* the part stays plain; the pair being logged matters more */ }
    return true;
  };

  /** A part goes from .jsonl to .jsonl.zst while the run continues. */
  const partFile = (part: string) => (existsSync(part) ? part : `${part}.zst`);

  return {
    append(pair: TracePair) {
      let start = sizeOf(path);
      // Someone rewrote the file (purge, compact): nothing known about it holds.
      if (start !== end) forget();
      else if (start >= windowLimit(partBytes, packer.restated()) && closePart()) start = 0;
      const started = opts.meter ? Bun.nanoseconds() : 0;
      const packed = packer.pack(pair);
      const data = Buffer.from(packed.text + "\n");
      const encoded = opts.meter ? Bun.nanoseconds() : 0;
      try { appendFileSync(path, data); }
      catch (error) {
        // A short disk write must not join the next successful record to a
        // torn line, and no later line may refer to what it held. This sink
        // is the sole appender of its run's file.
        try { truncateSync(path, start); } catch { /* disk may still be unavailable */ }
        forget();
        end = sizeOf(path);
        throw error;
      }
      if (packed.window !== content.window) content = { window: packed.window, items: [], blobs: [] };
      for (const i of packed.items) content.items.push({ ...i, start: start + i.start });
      for (const b of packed.blobs) content.blobs.push({ ...b, start: start + b.start });
      offsets.set(pair.id, { start, bytes: data.length });
      end = start + data.length;
      opts.meter?.appended(started, encoded, data.length);
    },

    /** One pair, in full. Null when it is not where it was written: the
     * caller can fall back to a search. */
    async read(id: string): Promise<TracePair | null> {
      const part = closed.get(id);
      const at = offsets.get(id);
      let fd: number | undefined;
      try {
        // The archive has its name before the plain file goes. Asking which
        // one exists and then opening it loses to an archiver in between.
        if (part) return (await findPair(part, id).catch(() => null)) ?? await findPair(`${part}.zst`, id);
        if (!at) return null;
        // Everything below is read through one descriptor, with the offsets
        // of this very moment: the file may be closed, or rewritten under
        // its name, between two reads.
        fd = openSync(path, "r");
        const known = content;
        const line = JSON.parse(await readSpan(fd, at));
        if (line?.id !== id || !line.request) return null; // rewritten since
        const needs = packedNeeds(line);
        if (!needs) return line;
        if (needs.window !== known.window) return await findPair(path, id);
        const items = new Map<number, unknown>();
        const blobs = new Map<number, string>();
        for (const [first, count] of needs.runs) await readItems(fd, known.items, first, count, items);
        for (const n of items.keys()) for (const [, blob] of known.items[n]!.holes) needs.blobs.push(blob);
        for (const n of new Set(needs.blobs)) blobs.set(n, JSON.parse(await readSpan(fd, known.blobs[n]!)));
        for (const [n, item] of items) fillHoles(item, known.items[n]!.holes, (b) => blobs.get(b)!);
        return restorePair(line, (n) => items.get(n), (n) => blobs.get(n)!);
      } catch { return null; }
      finally { if (fd !== undefined) closeSync(fd); }
    },

    /** The file a pair is in now, for tools that rewrite it. */
    fileOf: (id: string): string => { const part = closed.get(id); return part ? partFile(part) : path; },

    /** Bytes on disk: the live file and every closed part. */
    size: (): number => parts.reduce((sum, part) => sum + (sizeOf(part) || sizeOf(`${part}.zst`)), sizeOf(path)),
  };
}
