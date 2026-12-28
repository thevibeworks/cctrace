import { listAllRuns, listLiveInstances, type InstanceInfo } from "./instances";

// Which run holds a session. A session link names one conversation, so the
// answer is that conversation, a short list to choose from, or "nowhere". It
// is never "here is another one": ports are handed out first come, first
// served across every container on this machine, so the server a link reaches
// is often not the one the link was printed for.

export interface SessionPlace {
  kind: "live" | "saved";
  /** The run's registry id. */
  id: string;
  /** The session it holds, as the registry knows it. */
  sessionId: string;
  port?: number;
  project: string;
  projectPath: string;
  title: string;
  at: string;
}

/** Every session a run has carried: /clear, a nested `claude -p`, a resume. */
export function sessionsOf(run: InstanceInfo): string[] {
  const all = [...(Array.isArray(run.sessions) ? run.sessions : []), run.sessionId];
  return [...new Set(all.filter((s): s is string => typeof s === "string" && !!s))];
}

/** Shorter than this names too many sessions to be a name. */
export const MIN_SID = 6;

/** Does `want` (an id or the start of one) name `sid`? A masked id
 * (--redact-ids) keeps its first 8 characters, and only they can decide. */
export function sidMatches(sid: string, want: string): boolean {
  const s = sid.toLowerCase(), w = want.toLowerCase();
  if (w.length < MIN_SID) return false;
  if (!s.includes("*")) return s.startsWith(w);
  return s.slice(0, 8).startsWith(w.slice(0, 8));
}

/**
 * The places a session can be read, best first: a run that is recording it
 * now, else the newest finished run that carried it. Two different sessions
 * behind one prefix both come back, and the caller must ask instead of pick.
 */
export function placesOf(want: string, live: InstanceInfo[], runs: InstanceInfo[]): SessionPlace[] {
  const best = new Map<string, SessionPlace>();
  const offer = (run: InstanceInfo, kind: SessionPlace["kind"]) => {
    if (!run.id) return;
    // A viewer replays somebody else's trace; the run itself is the answer.
    if (kind === "live" && (run.mode === "view" || run.mode === "tail")) return;
    for (const sid of sessionsOf(run)) {
      if (!sidMatches(sid, want)) continue;
      const at = (kind === "live" ? run.startedAt : run.endedAt) || "";
      const had = best.get(sid);
      if (had && (had.kind === "live" && kind === "saved" || had.kind === kind && had.at >= at)) continue;
      best.set(sid, {
        kind, id: run.id, sessionId: sid, at,
        ...(kind === "live" ? { port: run.port } : {}),
        project: run.project || "", projectPath: run.projectPath || "", title: run.firstPrompt || "",
      });
    }
  };
  for (const run of live) offer(run, "live");
  for (const run of runs) if (run.endedAt && run.logFile) offer(run, "saved");
  return [...best.values()].sort((a, b) =>
    a.kind !== b.kind ? (a.kind === "live" ? -1 : 1) : b.at.localeCompare(a.at));
}

export async function whereIs(dataDir: string, want: string): Promise<SessionPlace[]> {
  return placesOf(want, await listLiveInstances(dataDir), listAllRuns(dataDir, true));
}
