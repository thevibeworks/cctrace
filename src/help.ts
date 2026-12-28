// The help. The first screen is for somebody who has not used cctrace yet;
// what a command does in full is one word further, `cctrace help COMMAND`.

import { DEFAULT_PORT, PORT_WALK } from "./instances";

const PORT_LAST = DEFAULT_PORT + PORT_WALK - 1;

export interface CommandHelp { line: string; usage: string; text: string }

export const COMMANDS: Record<string, CommandHelp> = {
  view: {
    line: "open a saved run in the browser",
    usage: "cctrace view [RUN] [--html] [--full] [--tail] [--slice a..b] [--port N] [--no-open]",
    text: "Reopen a saved run in the web UI, served from this machine (Ctrl-C stops it). RUN is a row of the list, latest, a session id, a part of the file name, or a .jsonl[.zst|.gz] path. Without one it lists the runs of this folder and asks. Every request of the session is on the page. Bodies that a later request sent again, or that are over the page's 32 MB, are fetched when you open them; --full puts every byte on the page. --html writes one file to share instead (a multi-GB session is about 30 MB). --tail follows a run that is being recorded. --slice a..b opens a part, as in the link of a slice.",
  },
  ps: {
    line: "runs going on now, with their pages",
    usage: "cctrace ps [--json]",
    text: "The runs going on now: how old, what was asked, the project and the page. --json has the process ids and the trace files too.",
  },
  history: {
    line: "every run of every project, newest first",
    usage: "cctrace history [--limit N | --all] [--json]",
    text: "Every run this machine knows, live and past, of every project, newest first. 30 rows; --limit N or --all for more.",
  },
  export: {
    line: "the session as Markdown, or its requests as JSONL",
    usage: "cctrace export [RUN] [--jsonl] [--out FILE]",
    text: "The session as an artifact: markdown transcript (every prompt + answer in full, one line per tool call) or --jsonl = the merged wire pair set of the whole session (every run, deduped). Without RUN it takes the same one as doctor. Writes stdout unless --out.",
  },
  doctor: {
    line: "what fills the context window, and what is wasted",
    usage: "cctrace doctor [RUN] [--json] [--show KEY] [--peak] [--step ID]",
    text: "Context health of one session: what the latest request window is made of (system prompt by section, tool schemas + the ones never called, harness injections recurring vs one-off, your words, tool results by tool), what is duplicated (exact, near, the same file/command asked again), the timeline (peak, compactions, cache hit) and the findings fixed rules fire. --show KEY prints the text behind any item; --json feeds the cctrace-doctor skill. Without RUN it is the run you are in, when you are in one, else the newest.",
  },
  perf: {
    line: "how fast the model answered",
    usage: "cctrace perf [RUN] [--json | --chunks]",
    text: "How fast the model calls were and what tracing them cost: first output, tokens per second, gaps between chunks, time spent in cctrace. RUN as for view; without one it is the run you are in, else the latest. --json has every metric, --chunks one CSV row per chunk.",
  },
  insights: {
    line: "tokens and cost by day, project and agent",
    usage: "cctrace insights [--since 7d] [--scan] [--json]",
    text: "Windowed usage aggregates across every project: runs/tokens/est cost by day, project, client, the heaviest sessions. --scan streams the window's traces for the wire truth — cache read/write split, per-model, the quota %% the client polled. Data for the cctrace-insights skill (--json).",
  },
  account: {
    line: "whose quota your runs spend, and what is left",
    usage: "cctrace account [--json]",
    text: "The accounts behind your runs: plan, runs, tokens and cost in the registry (30 days), what was used of each limit at the last reply, and the projects live on it now. Nothing to set up. Every reply says which account it was charged to, and the client asks its provider who that is.",
  },
  spec: {
    line: "the endpoints and fields seen on the wire",
    usage: "cctrace spec [RUN] [--out FILE] [--md] [--diff CATALOG.json]",
    text: "Observed-wire catalog: endpoints, methods, header names, body field shapes, SSE event types — sample counts and first/last-seen on every entry, values redacted (except content-negotiation headers and model ids). Without RUN it reads every trace of the project. --diff against a saved catalog prints what changed on the wire between two observations.",
  },
  store: {
    line: "where the runs are and what they take",
    usage: "cctrace store [--json]",
    text: "Where traces live and what they cost: the store root, one row per project (size, traces, newest), the total — and the commands that reclaim space.",
  },
  compress: {
    line: "archive what is still plain text",
    usage: "cctrace compress [--older-than N] [--keep-jsonl]",
    text: "zstd-archive traces, 40-60x on session traces (view reads .zst/.gz directly; upgrades old .gz).",
  },
  merge: {
    line: "one file per session instead of one per run",
    usage: "cctrace merge [--prune]",
    text: "Consolidate each session's pairs into one deduped session-<id>.jsonl; --prune drops merged sources. A run does this for its own session when it ends (--no-auto-merge keeps it from that); this does the whole folder.",
  },
  compact: {
    line: "fold what later requests repeat",
    usage: "cctrace compact [--zstd]",
    text: "Fold redundant bodies in saved traces (-95%+ on real sessions before Claude Code 2.1.289; its message-thread continues carry only deltas and are never stubbed): superseded messages request bodies become stubs (the longest request per thread-epoch stays full — the session view renders identically); telemetry/external/bootstrap collapse to meta-only except first/last/largest/slowest/errors. Loses the exact wire bytes of superseded requests (per-turn \"what exactly was sent\" diffing). Never deletes pairs. --zstd archives afterwards.",
  },
  purge: {
    line: "drop requests of a kind",
    usage: "cctrace purge [--drop CATS | --keep CATS]",
    text: "Drop categories from saved traces (default drop: telemetry,tokens,external — trims rows/noise, not disk).",
  },
  clean: {
    line: "delete pages that can be made again",
    usage: "cctrace clean",
    text: "Delete regenerable .html snapshots + empty traces.",
  },
  adopt: {
    line: "move old ./.cctrace folders into the store",
    usage: "cctrace adopt [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst]",
    text: "Move legacy ./.cctrace dirs into the store. No DIR: this project's + every one the run registry knows; --scan walks a tree. Same-disk moves are renames. --rebase: dirs mounted from another machine under FROM belong to projects at TO there (keys, markers and live checks use that machine's paths). --copy keeps the sources; --zst archives plain traces on the way in (streamed, decode-verified).",
  },
  title: {
    line: "sessions without a name, for the skill that names them",
    usage: "cctrace title [--force] [--json]\n         cctrace title set <id> \"<title>\"",
    text: "List sessions that need a name (the spine — your prompts + the agent's final answers, no tool calls, no sub-agents — with each digest), for the cctrace-title skill to name across subagents; --json feeds it, title set writes one back. Titles show in the dashboard, history, picker and header.",
  },
};

const FOLDERS = "view, spec, clean, merge, compress, purge and compact take --dir DIR (default: this project's folder in the store).";
const SWEEPS = "Shows its plan and changes nothing until you add --yes. --all takes every project in the store.";
const SWEEPERS = new Set(["compress", "merge", "compact", "purge", "clean"]);

const GROUPS: [string, [string, string][]][] = [
  ["Record", [
    ["cctrace", "run Claude Code, recorded, with a live page"],
    ["cctrace codex", "the same for codex, grok, kimi or opencode"],
    ["cctrace -- --continue", "what stands after -- goes to the agent"],
  ]],
  ["Look", names("view", "ps", "history", "export")],
  ["Ask", names("doctor", "perf", "insights", "account", "spec")],
  ["Keep", names("store", "compress", "merge", "compact", "purge", "clean")],
];
function names(...list: string[]): [string, string][] {
  return list.map((n) => ["cctrace " + n + (/^(view|export|doctor|perf|spec)$/.test(n) ? " [RUN]" : ""), COMMANDS[n]!.line]);
}

export const OPTIONS_HELP = `  --mode MODE        Capture mode: auto (default), mitm, base-url, node
  -s, --static       Static mode: no live server, write .jsonl + snapshot .html
  -p, --port PORT    Live UI port (default: ${DEFAULT_PORT}; walks ${DEFAULT_PORT}..${PORT_LAST}
                     when busy, then an OS-assigned port)
  --host ADDR        Address the live UI listens on (default 127.0.0.1; in a
                     container with its own network, 0.0.0.0). Whoever can
                     reach it can read the run. Or CCTRACE_HOST
  --allow-host NAME  Answer to this name too (a tunnel, a reverse proxy;
                     repeatable). Or CCTRACE_ALLOW_HOSTS=a,b
  --inform-agent     Append a note to the agent's system prompt (claude only):
                     you are traced, the live UI address, and how to bypass the
                     proxy for the one command that misbehaves behind one
  --messages-only    Only capture model API calls
  --live-bodies MODE folded (default): request bodies on demand; full: keep all
  --live-body-mb N   Retained live request-body budget in MB (default: 64)
  --perf MODE        Stream timings to record for model calls: chunks
                     (default: every chunk, up to 4096 a call), summary
                     (per call only) or off (first byte and first token)
  CCTRACE_REQUIRED_PROXY=http://host:port
                     Send everything through this HTTP proxy or fail: no
                     NO_PROXY, no --bypass-host, no direct connection
  --upstream-retry S MITM retry window for pre-send model failures: connect,
                     DNS, TLS handshake (default: 30s, 0 disables;
                     reset/timeout/HTTP responses never replay)
  --capture-external MITM every host (default: non-first-party hosts pass
                     through as opaque byte-counted tunnels). External
                     bodies over 64KB are summarized, not stored
  --intercept-host H Also MITM host H with FULL body capture (repeatable —
                     remote MCP servers, unusual providers)
  --bypass-host H    Exempt host H from the proxy entirely (repeatable):
                     appended to the child's NO_PROXY, so the tool talks
                     direct with its normal non-proxy behavior. For the
                     rare tool that misbehaves behind a proxy (wrangler).
                     Costs only that host's ~100B tunnel audit line
  --redact-ids       Also mask identity ids (session/user/device uuids) and
                     the safeguards classifier context (all but its version,
                     platform, permission mode and flags: name, home, cwd,
                     git state, paths) at capture time, for traces that will
                     leave the machine (or set CCTRACE_REDACT_IDS=1).
                     Credentials — tokens, keys, cookies — are ALWAYS
                     redacted, flag or not
  --no-open          Don't auto-open browser
  --print-ca         Print the MITM CA cert path and exit
  --log NAME         Custom log file base name
  --dir PATH         Log directory (default: the project's dir in the store,
                     ~/.local/share/cctrace/traces/<project-key>/)
  --fresh            Don't merge prior traces of a continued session
                     (also skips the exit auto-merge)
  --no-auto-merge    Don't consolidate this run's session into
                     session-<id>.jsonl at exit (see the merge subcommand)
  --no-compress      Leave the trace as plain .jsonl at exit (default:
                     archived to .jsonl.zst, 40-90x smaller; view reads both)
  --with FILE        Merge a specific trace file into the view (repeatable)
  --claude-path PATH Custom Claude binary path
  --client-path PATH Custom binary path for any client (codex/grok/kimi/opencode too)
  --data-dir PATH    MITM CA / data dir (default: ~/.local/share/cctrace;
                     or set CCTRACE_DATA_DIR. --cache-dir still works)
  --no-update-check  Skip the daily npm version check + upgrade prompt
                     (or set CCTRACE_NO_UPDATE_CHECK=1)
  -V, --version      Print the cctrace version and exit
  -h, --help         Show this help`;

export const MODES_HELP = `  mitm      TLS-intercepting proxy. Captures ALL traffic (messages, OAuth,
            usage/credits, MCP, telemetry). Auto-generates a CA trusted via
            NODE_EXTRA_CA_CERTS + a combined bundle for subprocesses.
            Default for native binaries; the only mode for non-Claude clients.
  base-url  Reverse proxy via ANTHROPIC_BASE_URL. Zero setup, but only
            sees /v1/messages (OAuth/usage bypass it). Claude only.
  node      Legacy fetch() injection via node --require. Only works for
            npm-installed (non-native) Claude. Auto-selected for JS installs.`;

export const EXAMPLES_HELP = `  cctrace                          # Auto mode, capture everything
  cctrace --mode base-url          # Lightweight, messages only, no CA
  cctrace -s                       # Static mode (files + snapshot .html)
  cctrace -- --continue            # Resume last Claude session, traced
  cctrace -- -p "explain this"     # Claude print mode, traced
  cctrace --mode base-url -- --model opus --continue
  cctrace codex -- exec "fix tests" # trace the OpenAI Codex CLI
  cctrace grok                      # trace the Grok CLI
  cctrace kimi                      # trace the Kimi Code CLI (Moonshot)
  cctrace opencode                  # trace opencode (all its providers)
  cctrace view                      # list traces, pick one (Enter = newest)
  cctrace view latest               # reopen the newest trace directly
  cctrace view trace-2026-07-08     # reopen a saved trace (filename fragment)
  cctrace view 4f9a2c1e             # reopen by Claude Code session id
  cctrace view 4f9a2c1e --html      # write a shareable snapshot .html instead
  cctrace view latest --slice a..b  # just a slice window (the @a..b of a slice link)
  cctrace view latest --tail        # follow a running capture's trace live (tail -f)
  cctrace purge --drop telemetry --yes # strip telemetry rows from saved traces

  Note: -p before "--" is cctrace's port; -p after "--" is Claude's print mode.`;

interface Paint { strong(s: string): string; quiet(s: string): string; mark(): string }

/** The first screen. */
export function mainHelp(p: Paint): string {
  const out = [p.mark() + "  see what your coding agent sends and receives", ""];
  for (const [title, rows] of GROUPS) {
    out.push(p.strong(title));
    for (const [cmd, what] of rows) out.push("  " + cmd.padEnd(26) + p.quiet(what));
    out.push("");
  }
  out.push("RUN is a row of the list, a session id, or latest.", "");
  out.push("cctrace help COMMAND   " + p.quiet("one command in full"));
  out.push("cctrace help options   " + p.quiet("every option of a recording, the modes and examples"));
  return out.join("\n");
}

/** One topic in full, or "" when there is no such topic. */
export function topicHelp(topic: string, p: Paint, width = 80): string {
  if (topic === "options") {
    return [p.strong("cctrace [AGENT] [OPTIONS] [-- WHAT THE AGENT GETS]"), "", OPTIONS_HELP, "", p.strong("Modes"), MODES_HELP, "", p.strong("Examples"), EXAMPLES_HELP].join("\n");
  }
  const c = COMMANDS[topic];
  if (!c) return "";
  const out = [p.strong("usage:   ") + c.usage, "", wrap(c.text, Math.min(width, 88))];
  if (SWEEPERS.has(topic)) out.push("", wrap(SWEEPS, Math.min(width, 88)));
  if (FOLDERS.includes(topic)) out.push("", wrap(FOLDERS, Math.min(width, 88)));
  return out.join("\n");
}

function wrap(text: string, width: number): string {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; }
    else line += (line ? " " : "") + word;
  }
  return lines.concat(line).join("\n");
}

/** The command somebody meant who typed one that does not exist: the
 * nearest by single letters, if it is near. */
export function meant(word: string): string {
  let best = "";
  let least = word.length > 4 ? 3 : 2; // what counts as too far
  for (const name of [...Object.keys(COMMANDS), "help"]) {
    const d = distance(word.toLowerCase(), name);
    if (d < least) { least = d; best = name; }
  }
  return best;
}
/** Edits between two words; two letters in the wrong order are one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}
