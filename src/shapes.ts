import { closeSync, openSync, statSync, unlinkSync, utimesSync } from "fs";
import { setPriority } from "os";
import { join } from "path";
import { tracePairs } from "./history";
import { listPastRuns, patchEntry, type InstanceInfo } from "./instances";
import { createShapeAcc } from "./run-shape";
import { foldShape } from "./shape";
import { projectTraceDir } from "./store";
import { selfExecArgv } from "./version";
import { findTraceCarrier } from "./view";

// Runs recorded before a run knew its shape: the runs page asks once for the
// missing ones, and a child at the lowest priority reads them, newest first,
// for a bounded time. The rest wait for the next time the page is opened.

const LOCK_STALE_MS = 120_000;
/** Reading 16 MB of archive takes up to 720 MB of memory and 8 MB up to 500;
 * a strip of cells is not worth more. Bigger old runs stay hollow. */
const MAX_CARRIER_BYTES = 8 * 1024 * 1024;
export const FILL_MS = 60_000;

const missing = (r: InstanceInfo) => r.shape === undefined && !!r.id && !!r.logFile && (r.messages ?? 1) > 0;

let asked = false;
/** Start the child, once per server, if there is anything for it to do. */
export function fillShapesOnce(dataDir: string, runs: InstanceInfo[]) {
  if (asked || !runs.some(missing)) return;
  asked = true;
  try {
    const p = Bun.spawn(selfExecArgv(["__shapes"]), {
      stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, CCTRACE_DATA_DIR: dataDir },
    });
    p.unref();
  } catch { /* the page shows hollow cells, which is the truth */ }
}

/** The child's work. Returns how many runs got a shape. */
export async function fillShapes(dataDir: string, budgetMs = FILL_MS): Promise<number> {
  const lock = join(dataDir, "shapes.lock");
  try {
    if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) return 0;
    unlinkSync(lock);
  } catch { /* no lock */ }
  try { closeSync(openSync(lock, "wx")); } catch { return 0; }
  try { setPriority(19); } catch { /* not allowed: it still ends by itself */ }
  const until = Date.now() + budgetMs;
  let done = 0;
  try {
    const runs = listPastRuns(dataDir).filter(missing).sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)));
    for (const r of runs) {
      if (Date.now() > until) break;
      const carrier = findTraceCarrier(r.logFile, r.sessionId, r.projectPath ? projectTraceDir(dataDir, r.projectPath) : undefined);
      if (!carrier || carrier.bytes > MAX_CARRIER_BYTES) continue;
      try { utimesSync(lock, new Date(), new Date()); } catch { /* raced */ }
      // A merged session file holds other runs too; the clock says which
      // pairs are this one's.
      const from = Date.parse(r.startedAt) / 1000 - 1;
      const to = Date.parse(r.endedAt || "") / 1000 + 1;
      const acc = createShapeAcc();
      try {
        for await (const pair of tracePairs(carrier.path)) {
          const at = pair.request?.timestamp || 0;
          if (at >= from && !(at > to)) acc.add(pair);
        }
      } catch { continue; } finally {
        // One run's pairs must not wait in memory for the next one's.
        Bun.gc(true);
      }
      if (patchEntry(dataDir, r.id!, { shape: foldShape(acc.acts) })) done++;
    }
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
  return done;
}
