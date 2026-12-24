import type { TracePair } from "./types";

// How a trace line avoids repeating what an earlier line already holds.
//
// Most clients re-send the whole conversation with every model call, so a
// trace that writes each request in full grows with turns x history. On a
// real 5-day codex run that was 34 GiB, nearly all of it items (screenshots
// first) the file already had (issue #123).
//
// So a line stores only what is new, in two kinds of numbered things:
//
//   items  the records of a list in the request body (input, messages,
//          tools, system). A re-sent history is one or two runs of
//          consecutive numbers, however long it is.
//   blobs  long strings: a screenshot inside an item, the instructions. They
//          are apart from the items because the item around a screenshot
//          changes (Claude moves its cache_control marker every turn) while
//          the screenshot does not.
//
//   {"packed":{"w":..,"items":[42,2],"blobs":[7,1],"line":..,"body":..,
//     "keys":["instructions","input"],"newBlobs":["data:image.."],
//     "holes":[[43,["content",0,"image_url"],7]],"newItems":[A,B]},
//    "id":"..","request":{..,"body":{"instructions":0,"input":[[0,44]]}},..}
//
//   w         the window the numbers belong to; a new w starts from nothing
//   items     number of the first new item, and how many there are
//   blobs     the same for blobs
//   line      length of this line, had it been written in full
//   body      length of the request body as JSON
//   keys      the body fields that are packed: a list is runs of
//             [first item, count], a string is one blob number
//   holes     where in an item (null there) a blob goes
//
// It is still one line per pair, and everything that identifies the pair
// (id, url, headers, session id, response) stays in it as plain JSON. A line
// with nothing worth packing is written exactly as before, so old traces and
// small ones are the same format. Reading a line back gives the pair that was
// written, key order included.
//
// Numbers only reach back to the start of their window, so a file (or one
// part of a long run) reads on its own, and a reader never holds more than a
// window of content.

/** Text shorter than this is cheaper to repeat than to number. */
const MIN_CHARS = 4096;

/** Bytes of content one window may hold: the most a reader keeps in memory. */
export const PACK_WINDOW_BYTES = 256 * 1024 * 1024;

/**
 * How large a window (or a part of a long run) grows before the next starts.
 * A new one has to state the conversation again, so it must be worth that: at
 * least four times `restated`, the most one line had to write out. Without
 * the second half, a history larger than the limit would be written in full
 * every turn, which is the growth packing exists to stop.
 */
export const windowLimit = (limit: number, restated: number): number => Math.max(limit, 4 * restated);

type Run = [first: number, count: number];
/** A blob's place in an item: the path to it, and its number. */
export type Hole = [path: (string | number)[], blob: number];

interface PackHeader {
  w: number;
  items: Run;
  blobs: Run;
  line: number;
  body: number;
  keys: string[];
  newBlobs: string[];
  holes: [item: number, ...Hole][];
  newItems: unknown[];
}

type PackedPair = TracePair & { packed?: PackHeader };

// ---- sizes ----
//
// In characters of JSON, the unit every read budget counts in: a packed
// trace has to give the page the same trace in full gives.

const bodySizes = new WeakMap<object, number>();

/**
 * Length of a request body as JSON. A body that was packed or unpacked here
 * already knows its own; measuring one means serializing a whole
 * conversation, up to 76 MB of it per request on the run above.
 */
export function bodySize(body: unknown): number {
  if (body == null) return 0;
  const known = typeof body === "object" ? bodySizes.get(body) : undefined;
  if (known !== undefined) return known;
  try { return JSON.stringify(body)?.length ?? 0; } catch { return 0; }
}

const HEADER = /^\{"packed":\{"w":(\d+),"items":\[(\d+),(\d+)\],"blobs":\[(\d+),(\d+)\],"line":(\d+),/;
// `packed` is written first and a real pair never starts with it, so a look
// at the head of the line is proof either way. No line is parsed for this.
function headerOf(line: string): Pick<PackHeader, "w" | "items" | "blobs" | "line"> | null {
  const m = HEADER.exec(line.slice(0, 128));
  if (!m) return null;
  const [w, item, items, blob, blobs, full] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  return { w, items: [item, items], blobs: [blob, blobs], line: full };
}

/** Length of a trace line as if it were written in full. Read budgets count
 * this: what a pair costs once it is a pair again. */
export function lineSize(line: string): number {
  return headerOf(line)?.line ?? line.length;
}

// ---- writing ----

/** Feed a JSON value to a hash without serializing it: strings go in as they
 * are, behind their length. 5x faster than hashing the JSON of a screenshot. */
function digestInto(h: Bun.CryptoHasher, v: unknown): void {
  if (typeof v === "string") {
    // Half an emoji (a client cut a string by length) has no UTF-8 form, and
    // every one of them would hash alike; its JSON escape tells them apart.
    if (v.isWellFormed()) h.update(`s${v.length}:`).update(v);
    else h.update(`u${v.length}:`).update(JSON.stringify(v));
  }
  else if (Array.isArray(v)) {
    h.update(`a${v.length}:`);
    for (const x of v) digestInto(h, x);
  } else if (v && typeof v === "object") {
    const keys = Object.keys(v);
    h.update(`o${keys.length}:`);
    for (const k of keys) {
      digestInto(h, k);
      digestInto(h, (v as Record<string, unknown>)[k]);
    }
  } else h.update(`j${v};`);
}

function digest(v: unknown): string {
  const h = new Bun.CryptoHasher("sha256");
  digestInto(h, v);
  return h.digest("base64");
}

/** Does this list hold at least `min` characters of text? Stops counting there. */
function holdsAtLeast(list: unknown[], min: number): boolean {
  let n = 0;
  const count = (v: unknown): boolean => {
    if (typeof v === "string") n += v.length;
    else if (v && typeof v === "object") {
      for (const k in v) {
        n += k.length;
        if (count((v as Record<string, unknown>)[k])) return true;
      }
    } else n += 4;
    return n >= min;
  };
  return list.some(count);
}

const isRecordList = (v: unknown): v is object[] => Array.isArray(v) && v.every((x) => x !== null && typeof x === "object");

function packableKeys(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  return Object.entries(body)
    .filter(([, v]) => (typeof v === "string" ? v.length >= MIN_CHARS : isRecordList(v) && holdsAtLeast(v, MIN_CHARS)))
    .map(([k]) => k);
}

function toRuns(numbers: number[]): Run[] {
  const runs: Run[] = [];
  for (const n of numbers) {
    const last = runs[runs.length - 1];
    if (last && last[0] + last[1] === n) last[1]++;
    else runs.push([n, 1]);
  }
  return runs;
}

/** Take the long strings out of an item: a copy with null in their place, or
 * the item itself when it has none. */
function cutBlobs(v: unknown, blobNumber: (s: string) => number, holes: Hole[], path: (string | number)[] = []): unknown {
  if (typeof v === "string") {
    if (v.length < MIN_CHARS) return v;
    holes.push([path, blobNumber(v)]);
    return null;
  }
  if (!v || typeof v !== "object") return v;
  let copy: Record<string | number, unknown> | null = null;
  for (const k of Array.isArray(v) ? v.keys() : Object.keys(v)) {
    const from = (v as Record<string | number, unknown>)[k];
    const to = cutBlobs(from, blobNumber, holes, [...path, k]);
    if (to !== from) (copy ??= (Array.isArray(v) ? [...v] : { ...v }) as Record<string | number, unknown>)[k] = to;
  }
  return copy ?? v;
}

/** Where a thing was written: byte offset in the line, and length. */
export interface Span { start: number; bytes: number }

export interface PackedLine {
  text: string;
  /** Window the line belongs to. */
  window: number;
  /** What the line defines, in number order: what lets a live trace read one
   * pair back by offset. */
  items: (Span & { holes: Hole[] })[];
  blobs: Span[];
}

/** Things written once and then named by number, and their JSON lengths. */
interface Table { numbers: Map<string, number>; sizes: number[] }
const emptyTable = (): Table => ({ numbers: new Map(), sizes: [] });

/** Writes pairs as trace lines. One per file being written: its numbers only
 * mean something inside that file. */
export function createPacker(windowBytes = PACK_WINDOW_BYTES) {
  let window = 0;
  let items = emptyTable();
  let blobs = emptyTable();
  let held = 0;
  let largest = 0;

  /** Start over: nothing written so far will be referred to again. */
  const reset = () => {
    // Random, not a counter: two windows must differ even when they were
    // written by different processes into one file.
    window = crypto.getRandomValues(new Uint32Array(1))[0]!;
    items = emptyTable();
    blobs = emptyTable();
    held = 0;
    largest = 0;
  };
  reset();

  const pack = (pair: TracePair): PackedLine => {
    const body = pair.request?.body as Record<string, unknown>;
    const keys = packableKeys(body);
    if (!keys.length) return { text: JSON.stringify(pair), window, items: [], blobs: [] };
    if (held >= windowLimit(windowBytes, largest)) reset();

    const firstItem = items.sizes.length;
    const firstBlob = blobs.sizes.length;
    const newItems: { json: string; holes: Hole[] }[] = [];
    const newBlobs: string[] = [];

    const blobNumber = (s: string): number => {
      const key = digest(s);
      let n = blobs.numbers.get(key);
      if (n === undefined) {
        const text = JSON.stringify(s);
        blobs.numbers.set(key, (n = blobs.sizes.length));
        blobs.sizes.push(text.length);
        newBlobs.push(text);
      }
      return n;
    };
    const itemNumber = (v: unknown): number => {
      const key = digest(v);
      let n = items.numbers.get(key);
      if (n === undefined) {
        const holes: Hole[] = [];
        const json = JSON.stringify(cutBlobs(v, blobNumber, holes));
        items.numbers.set(key, (n = items.sizes.length));
        items.sizes.push(holes.reduce((sum, [, b]) => sum + blobs.sizes[b]! - 4, json.length)); // 4: its null
        newItems.push({ json, holes });
      }
      return n;
    };

    // The fields go in as numbers; `saved` is what that took off the line.
    const short: Record<string, unknown> = { ...body };
    let saved = 0;
    for (const k of keys) {
      const v = body[k];
      let full: number;
      if (typeof v === "string") full = blobs.sizes[(short[k] = blobNumber(v)) as number]!;
      else {
        const list = (v as unknown[]).map(itemNumber);
        short[k] = toRuns(list);
        full = list.reduce((sum, n) => sum + items.sizes[n]!, 1 + list.length); // [] and commas
      }
      saved += full - JSON.stringify(short[k]).length;
    }
    const rest = JSON.stringify({ ...pair, request: { ...pair.request, body: short } });
    const fullBody = JSON.stringify(short).length + saved;
    bodySizes.set(body, fullBody);

    // Written by hand so that the content is serialized once, and where each
    // thing lands is known.
    let text = `{"packed":{"w":${window},"items":[${firstItem},${newItems.length}],"blobs":[${firstBlob},${newBlobs.length}]`
      + `,"line":${rest.length + saved},"body":${fullBody},"keys":${JSON.stringify(keys)},"newBlobs":[`;
    let at = Buffer.byteLength(text);
    const place = (json: string): Span => {
      const span = { start: at, bytes: Buffer.byteLength(json) };
      at += span.bytes + 1; // its comma
      return span;
    };
    const blobSpans = newBlobs.map(place);
    const holes: PackHeader["holes"] = newItems.flatMap((item, i) => item.holes.map(([path, blob]): PackHeader["holes"][number] => [firstItem + i, path, blob]));
    const between = `],"holes":${JSON.stringify(holes)},"newItems":[`;
    at += Buffer.byteLength(between) - (newBlobs.length ? 1 : 0); // the last blob has no comma
    const itemSpans = newItems.map((item) => ({ ...place(item.json), holes: item.holes }));
    text += `${newBlobs.join(",")}${between}${newItems.map((item) => item.json).join(",")}]},${rest.slice(1)}`;

    const wrote = [...blobSpans, ...itemSpans].reduce((sum, s) => sum + s.bytes, 0);
    held += wrote;
    largest = Math.max(largest, wrote);
    return { text, window, items: itemSpans, blobs: blobSpans };
  };

  return {
    pack,
    reset,
    /** The most content one line of this window had to write out. */
    restated: () => largest,
  };
}

// ---- reading ----

/** What a parsed line needs before it is a pair again; null for a line
 * written in full. */
export function packedNeeds(parsed: unknown): { window: number; runs: Run[]; blobs: number[] } | null {
  const pair = parsed as PackedPair | null;
  if (!pair?.packed) return null;
  const fields = pair.packed.keys.map((k) => (pair.request.body as Record<string, unknown>)[k]);
  return {
    window: pair.packed.w,
    runs: fields.filter((v) => typeof v !== "number").flat() as Run[],
    blobs: fields.filter((v) => typeof v === "number"),
  };
}

/** Put an item's blobs back. All of them or, if one is missing, none. */
export function fillHoles(item: unknown, holes: Hole[], blob: (n: number) => string): void {
  const values = holes.map(([, n]) => blob(n));
  holes.forEach(([path], i) => {
    let at = item as Record<string | number, unknown>;
    for (const k of path.slice(0, -1)) at = at[k] as Record<string | number, unknown>;
    at[path[path.length - 1]!] = values[i];
  });
}

/** Put the content back into a parsed line. Items are shared between the
 * pairs that hold them, never copied: treat them as read-only. */
export function restorePair(parsed: unknown, item: (n: number) => unknown, blob: (n: number) => string): TracePair {
  const pair = parsed as PackedPair;
  if (!pair?.packed) return pair;
  const body = pair.request.body as Record<string, unknown>;
  for (const k of pair.packed.keys) {
    const v = body[k];
    if (typeof v === "number") { body[k] = blob(v); continue; }
    const list: unknown[] = [];
    for (const [first, count] of v as Run[]) for (let n = first; n < first + count; n++) list.push(item(n));
    body[k] = list;
  }
  bodySizes.set(body, pair.packed.body);
  delete pair.packed;
  return pair;
}

const within = ([first, count]: Run, n: number) => n >= first && n < first + count;
const missing = () => new Error("refers to content that is not in this trace");

/**
 * Reads the lines of ONE trace file, in order. Every line goes through
 * `read` or `skip`: a line the caller has no use for may still hold content
 * a later one refers to.
 */
export function createUnpacker() {
  let window = -1;
  let items: unknown[] = [];
  let blobs: string[] = [];
  let holes = new Map<number, Hole[]>();
  // Skipped lines that define something, parsed only if it is needed: a
  // session-scoped read of a run with a hundred sessions never parses the
  // other ninety-nine.
  let unread: { items: Run; blobs: Run; line: string }[] = [];

  const enter = (h: Pick<PackHeader, "w" | "items" | "blobs">) => {
    if (h.w === window && (h.items[0] || h.blobs[0])) return;
    window = h.w;
    items = [];
    blobs = [];
    holes = new Map();
    unread = [];
  };
  const define = (h: PackHeader) => {
    h.newBlobs.forEach((v, i) => { blobs[h.blobs[0] + i] = v; });
    h.newItems.forEach((v, i) => { items[h.items[0] + i] = v; });
    for (const [n, path, blob] of h.holes) {
      const own = holes.get(n);
      if (own) own.push([path, blob]);
      else holes.set(n, [[path, blob]]);
    }
  };
  const load = (kind: "items" | "blobs", n: number) => {
    const i = unread.findIndex((u) => within(u[kind], n));
    if (i !== -1) define((JSON.parse(unread.splice(i, 1)[0]!.line) as PackedPair).packed!);
  };

  // Content that is not there was on a line that is damaged, so the line
  // asking for it cannot be read in full either: callers count the two alike.
  const blob = (n: number): string => {
    if (blobs[n] === undefined) load("blobs", n);
    if (blobs[n] === undefined) throw missing();
    return blobs[n]!;
  };
  const item = (n: number): unknown => {
    if (items[n] === undefined) load("items", n);
    if (items[n] === undefined) throw missing();
    const own = holes.get(n);
    if (own) {
      fillHoles(items[n], own, blob);
      holes.delete(n);
    }
    return items[n];
  };

  return {
    /** The line's parsed value, whole again. Throws when it is not JSON or
     * needs content from a line that was damaged. */
    read(line: string): TracePair {
      const parsed = JSON.parse(line) as PackedPair;
      if (parsed?.packed) {
        enter(parsed.packed);
        define(parsed.packed);
      }
      return restorePair(parsed, item, blob);
    },
    skip(line: string): void {
      const h = headerOf(line);
      if (!h) return;
      enter(h);
      if (h.items[1] || h.blobs[1]) unread.push({ items: h.items, blobs: h.blobs, line });
    },
  };
}

/**
 * Rewrite trace lines: `edit` returns the pair to keep (itself or a changed
 * one), or null to drop it. Lines cannot simply be filtered out of a packed
 * file, because a later line may refer to an item the dropped one held.
 * A damaged line is kept byte for byte.
 */
export function rewriteLines(lines: Iterable<string>, edit: (pair: TracePair, index: number) => TracePair | null): string[] {
  const unpacker = createUnpacker();
  const packer = createPacker();
  const out: string[] = [];
  let index = -1;
  for (const line of lines) {
    index++;
    if (!line.trim()) continue;
    let pair: TracePair;
    try {
      pair = unpacker.read(line);
    } catch {
      out.push(line);
      packer.reset(); // it may name a window of its own
      continue;
    }
    if (!pair || typeof pair !== "object") { out.push(line); continue; } // JSON, but not ours to judge
    const kept = edit(pair, index);
    if (kept) out.push(kept === pair && !headerOf(line) && !packableKeys(pair.request?.body).length ? line : packer.pack(kept).text);
  }
  return out;
}
