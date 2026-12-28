import { closeSync, openSync, statSync, unlinkSync, utimesSync } from "fs";
import { setPriority } from "os";
import { join } from "path";
import { accountCard, accountOf, learnAccount, readAccounts } from "./account";
import { categorizeUrl } from "./categorize";
import { wireTables } from "./clients";
import { runFiles, tracePairs } from "./history";
import { listPastRuns, patchEntry, type InstanceInfo } from "./instances";
import { createShapeAcc } from "./run-shape";
import { foldShape } from "./shape";
import { projectTraceDir } from "./store";
import { selfExecArgv } from "./version";
import { findTraceCarrier } from "./view";

// Runs recorded before a run knew its shape (0.57) or its account (0.58): the
// runs page asks once for the missing ones, and a child at the lowest priority
// reads them, newest first, for a bounded time. The rest wait for the next
// time the page is opened.

const LOCK_STALE_MS = 120_000;
/** Reading 16 MB of archive takes up to 720 MB of memory and 8 MB up to 500;
 * a strip of cells is not worth more. Bigger old runs stay hollow. */
const MAX_CARRIER_BYTES = 8 * 1024 * 1024;
export const FILL_MS = 60_000;

/** The account is on the first model call, so finding it stops there. This
 * bounds the search in a merged file, where the run's own calls come late. */
const ACCOUNT_BYTES = 256 * 1024 * 1024;
/** Who that is may be said a little later: how far to read on for it. */
const IDENTITY_PAIRS = 200;

const readable = (r: InstanceInfo) => !!r.id && !!r.logFile && (r.messages ?? 1) > 0;
const noShape = (r: InstanceInfo) => readable(r) && r.shape === undefined;
const noAccount = (r: InstanceInfo) => readable(r) && r.account === undefined;
const missing = (r: InstanceInfo) => noShape(r) || noAccount(r);

/** Whose quota a run spent, "" when its calls do not say. On the way it learns
 * who that is, if the trace has it and nobody knew. */
async function runAccount(dataDir: string, path: string, from: number, to: number): Promise<string> {
  const wire = wireTables();
  const known = (key: string) => key.startsWith("@") || !!accountCard(readAccounts(dataDir), key).email;
  let bytes = 0, account = "", after = 0;
  for await (const pair of tracePairs(path, undefined, (n) => { bytes += n; })) {
    learnAccount(dataDir, pair);
    const at = pair.request?.timestamp || 0;
    if (!account && at >= from && !(at > to) && categorizeUrl(pair.request.url) === "messages") account = accountOf(pair, wire);
    if (account && (known(account) || ++after > IDENTITY_PAIRS)) break;
    if (bytes > ACCOUNT_BYTES) break;
  }
  return account;
}

const liveAccounts = new Map<string, Promise<string>>();
/**
 * The account of a live run whose own cctrace is too old to say (its registry
 * entry is rewritten every heartbeat, so it cannot be patched): read off its
 * trace once, and remembered here.
 */
export function liveAccount(dataDir: string, run: InstanceInfo): Promise<string> {
  if (run.account !== undefined || !run.id || !run.logFile || run.mode === "view" || run.mode === "tail") return Promise.resolve(run.account ?? "");
  const id = run.id;
  let found = liveAccounts.get(id);
  if (!found) {
    found = (async () => {
      // The trace may have been cut into parts; the first call can be in any.
      for (const path of runFiles(run.logFile)) {
        const account = await runAccount(dataDir, path, Date.parse(run.startedAt) / 1000 - 1, Infinity).catch(() => "");
        if (account) return account;
      }
      liveAccounts.delete(id); // no model call yet: look again next time
      return "";
    })();
    liveAccounts.set(id, found);
  }
  return found;
}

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

/** The child's work. Returns how many runs it filled in. */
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
      if (!carrier) continue;
      try { utimesSync(lock, new Date(), new Date()); } catch { /* raced */ }
      // A merged session file holds other runs too; the clock says which
      // pairs are this one's.
      const from = Date.parse(r.startedAt) / 1000 - 1;
      const to = Date.parse(r.endedAt || "") / 1000 + 1;
      const patch: Partial<InstanceInfo> = {};
      if (noAccount(r)) {
        try { patch.account = await runAccount(dataDir, carrier.path, from, to); } catch { /* unreadable: ask again another day */ }
      }
      const acc = createShapeAcc();
      if (noShape(r) && carrier.bytes <= MAX_CARRIER_BYTES) try {
        for await (const pair of tracePairs(carrier.path)) {
          const at = pair.request?.timestamp || 0;
          if (at >= from && !(at > to)) acc.add(pair);
        }
        patch.shape = foldShape(acc.acts);
      } catch { /* no picture of it, then */ } finally {
        // One run's pairs must not wait in memory for the next one's.
        Bun.gc(true);
      }
      if (Object.keys(patch).length && patchEntry(dataDir, r.id!, patch)) done++;
    }
  } finally {
    try { unlinkSync(lock); } catch { /* already gone */ }
  }
  return done;
}
