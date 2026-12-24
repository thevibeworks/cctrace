import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { traceLines } from "./history";
import { extractSessionId } from "./summarize";
import { wireTables } from "./clients";

// Which sessions does a trace file hold, and how big is it unpacked?
//
// A live run asks about every file in its project, each time a session id it
// has not seen shows up on the wire. The only way to answer used to be
// decoding the file, and a run that spawns a hundred headless children asks
// a hundred times: 91 archives open at once, 14.6 GiB of RSS (issue #123).
//
// So the answer is kept, in `sessions.json` beside the traces: written when a
// file is archived, and on first use for files older than the index. It is a
// cache, never a source of truth. An entry counts only while the file still
// has the size and mtime it was read at, so deleting the index, losing a
// concurrent update or rewriting a trace costs one decode, not an answer.

export const INDEX_NAME = "sessions.json";

/** `bytes` is what the file decodes to; the rest says which version of the
 * file this is about. */
interface Entry { size: number; mtime: number; ino?: number; bytes: number; sids: string[] }
type Entries = Record<string, Entry>;

const WIRE = wireTables();
const ID_KEYS = [...new Set(Object.values(WIRE).flatMap((w) => [w.sessionHeader, w.sessionBodyField ?? ""])), "user_id"].filter(Boolean);
const ID_FIELD = new RegExp(`"(${ID_KEYS.map((k) => k.replace(/[^\w-]/g, "\\$&")).join("|")})":("(?:[^"\\\\]|\\\\.)*")`, "g");

/**
 * Add the session ids a raw trace line carries, without parsing it: the
 * fields extractSessionId reads, found by name. One pass over a 60 MB line
 * takes about 4 ms. It can report an id the pair is not attributed to (which
 * costs a needless read) but never misses one it is.
 */
export function sessionIdsIn(line: string, into: Set<string>): void {
  for (const [, key, literal] of line.matchAll(ID_FIELD)) {
    let value: string;
    try { value = JSON.parse(literal!); } catch { continue; }
    if (!value) continue;
    if (key !== "user_id") into.add(value);
    const id = extractSessionId({ request: { body: { metadata: { user_id: value } } } });
    if (id) into.add(id);
  }
}

const stampOf = (path: string) => {
  const st = statSync(path);
  // Whole milliseconds: mounts of one store disagree below that.
  return { size: st.size, mtime: Math.floor(st.mtimeMs), ino: st.ino };
};

/** The last index read. A pass over a dir asks once per file, and parsing it
 * each time costs files x files. Every write is a new file (tmp + rename),
 * so its stamp tells when to read again. */
let lastIndex = { path: "", size: 0, mtimeMs: 0, ino: 0, entries: {} as Entries };

function readIndex(dir: string): Entries {
  const path = join(dir, INDEX_NAME);
  try {
    const { size, mtimeMs, ino } = statSync(path);
    if (lastIndex.path === path && lastIndex.size === size && lastIndex.mtimeMs === mtimeMs && lastIndex.ino === ino) return lastIndex.entries;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const entries: Entries = parsed?.v === 1 && parsed.files && typeof parsed.files === "object" ? parsed.files : {};
    lastIndex = { path, size, mtimeMs, ino, entries };
    return entries;
  } catch { return {}; }
}

/** Fail-soft: a dir that cannot be written just has no index. */
function writeEntry(path: string, entry: Entry): void {
  const dir = dirname(path);
  const files: Entries = {};
  for (const [name, e] of Object.entries(readIndex(dir))) {
    if (existsSync(join(dir, name))) files[name] = e; // a file that is gone takes its entry with it
  }
  files[basename(path)] = entry;
  const tmp = join(dir, `${INDEX_NAME}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify({ v: 1, files }));
    renameSync(tmp, join(dir, INDEX_NAME));
  } catch { /* no index here */ }
}

/** Far more than one id field: a field cut by the end of the last read is
 * seen whole by the next one. */
const OVERLAP = 64 * 1024;

/** What one decode of a trace file tells, short of its pairs. */
export interface TraceFacts {
  /** Session ids its lines mention. */
  sids: Set<string>;
  /** Bytes it decodes to. */
  bytes: number;
}

/** Decode a trace to its end and record what it holds. Always a real read:
 * its byte count is the proof that lets an archive's source be deleted. An
 * archive is read under its `.tmp` name and recorded as the `name` it is
 * about to get (a rename keeps size, mtime and inode). */
export async function decodeFacts(path: string, name = path): Promise<TraceFacts> {
  return decodeFrom(path, stampOf(path), 0, new Set(), name);
}

/**
 * The same facts from the index, decoding only a file it does not know. A
 * plain trace another run is still appending to is read from where the last
 * look ended. `onDecode` hears the file's size when it does have to be read.
 */
export async function traceFacts(path: string, onDecode?: (bytes: number) => void): Promise<TraceFacts> {
  const now = stampOf(path);
  const known = readIndex(dirname(path))[basename(path)];
  if (known && known.size === now.size && known.mtime === now.mtime) return { sids: new Set(known.sids), bytes: known.bytes };
  onDecode?.(now.size);
  const grew = !!known && path.endsWith(".jsonl") && known.ino === now.ino && now.size > known.size;
  return grew ? decodeFrom(path, now, Math.max(0, known.size - OVERLAP), new Set(known.sids)) : decodeFrom(path, now, 0, new Set());
}

async function decodeFrom(path: string, stamp: ReturnType<typeof stampOf>, start: number, sids: Set<string>, name = path): Promise<TraceFacts> {
  let bytes = start;
  for await (const line of traceLines(path, { start, name, onBytes: (n) => { bytes += n; } })) sessionIdsIn(line, sids);
  writeEntry(name, { ...stamp, bytes, sids: [...sids] });
  return { sids, bytes };
}
