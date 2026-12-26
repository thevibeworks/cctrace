#!/usr/bin/env bun

import { basename, dirname, join, relative, resolve } from "path";
import { mkdirSync, existsSync, unlinkSync, writeFileSync, statSync, readFileSync, utimesSync } from "fs";
import { spawn, type ChildProcess } from "child_process";
import { createServer, renderSnapshot, verifySnapshot } from "./server";
import { bindOptions, bindTo, type BindOptions } from "./guard";
import { fillShapes } from "./shapes";
import { createCapturer, traceIdentityEnv, bypassHostEnv, type CaptureMode, type Capturer } from "./capture";
import { isNativeBinary, resolveClaudeBashWrapper } from "./detect";
import { ensureCerts, migrateCaDir, buildInterceptSet } from "./certs";
import { parseCliArgs, CliUsageError, captureTuning, perfMode } from "./args";
import { loadPriorPairs, loadTraceFiles, newestPriorSessionId, readTracePairs, tracePairs, partsOnce, runFiles, runDiskBytes, isPart, type TraceParseStats } from "./history";
import { parseWindow, runInWindow, foldRuns, createScanFold } from "./insights";
import { CATALOG_FORMAT, createSpecAccumulator, diffSpecCatalogs, renderSpecDiff, renderSpecMarkdown } from "./spec";
import { extractSessionId } from "./summarize";
import { termWrite, muteTerm, unmuteTerm } from "./termlog";
import { writeView, resolveView, resolveTraceFiles, applySlice, followTrace, listTraceInfos, peekTrace, findTraceCarrier, truncationNotice, traceSizes, ViewError, VIEW_BYTES, type ViewOpts } from "./view";
import { planTitles, setTitle, cleanTitle, titleFor, titleLookup, mainSessionId, type TitleJob } from "./title";
import { diagnoseSession, renderDoctor } from "./doctor";
import { renderTranscript } from "./transcript";
import {
  resolveTraceDirs, ensureProjectDir, projectTraceDir, projectPathOf, listStoreProjects, storeRoot,
  registryLegacyDirs, scanLegacyDirs, planAdopt, applyAdopt, liveLogFiles, parseRebase, staleSealJobs, LEGACY_DIRNAME, type TraceDirs, type Rebase,
} from "./store";
import { registerInstance, patchEntry, listLiveInstances, listPastRuns, listAllRuns, SCAN_PORTS, DEFAULT_PORT, PORT_WALK, type InstanceHandle, type InstanceInfo } from "./instances";
import { CLIENTS, findClientBinary, wireTables } from "./clients";
import {
  CCTRACE_VERSION, NPM_PACKAGE, readUpdateCache, writeUpdateCache, refreshUpdateCache, availableUpdate,
  versionWithCommit, selfExecArgv, IS_COMPILED,
} from "./version";
import type { PageMeta } from "./ui";
import { pricingCatalog, refreshPricingCache } from "./pricing-catalog";
import {
  planClean, applyClean, planMerge, applyMerge, planCompress, applyCompress,
  planPurge, applyPurge, purgePairsById, human, archiveTrace, planStaleSweep, sweepOrphanTmps, type MergeProgress, type ArchiveStamp, type FailedFile,
} from "./storage";
import { planCompact, applyCompact } from "./compact";
import { CATEGORIES, categorizeUrl } from "./categorize";
import { createTraceSummary, type TraceStats } from "./report";
import { createTraceLog } from "./trace-log";
import { RunMeter } from "./perf-run";
import { CHUNK_CSV_HEADER, chunkCsv, performanceReport, renderPerformance, targetPairs } from "./perf-report";
import { PINNED_CLIENT_ENV, pinnedEnv, requiredProxy } from "./upstream";
import { setIdentityRedaction } from "./redact";
import { parseArgs } from "util";
import type { TracePair, TraceStart } from "./types";
import { firstPromptOfPair } from "./session";

// Live-UI port: DEFAULT_PORT (8722 — TRAC on a phone keypad) lives in
// instances.ts so the discovery sweep and the allocation walk stay one list.

// IS_COMPILED (version.ts): running as a `bun build --compile` standalone
// binary, sources in the virtual /$bunfs. Matters twice here: the on-disk
// cache can't sit next to the (virtual) sources, and bun's CLI quirk below
// doesn't apply.

// cctrace [OPTIONS] [-- CLAUDE_ARGS...] — everything after "--" goes to the
// Claude CLI verbatim; unknown flags before it error with a hint (args.ts).
function parseArgvOrExit(argv: string[]) {
  try {
    return parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      let msg = err.message;
      // When run through bun's CLI (bunx / bun run / the bun-link shim), bun
      // itself eats a LEADING "--", so `cctrace -- --continue` reaches us as
      // `--continue` and lands here. The compiled binary is immune.
      if (!IS_COMPILED && msg.includes('put it after "--"')) {
        msg += `\n  note: bun run/bunx/bun link eats a leading "--". If you already typed one,` +
          `\n  install the compiled binary (make install) or put a cctrace flag before "--".`;
      }
      console.error(`[cctrace] ${msg}`);
      process.exit(1);
    }
    throw err;
  }
}
// Subcommands (view/clean/merge/compress) bypass the OPTIONS/-- grammar, so
// detect them before the strict parser rejects their positionals.
const RAW_ARGV = Bun.argv.slice(2);
const ARGV_HEAD = RAW_ARGV[0] ?? "";
const SUBCOMMANDS = new Set(["view", "clean", "merge", "compress", "purge", "compact", "ps", "spec", "history", "store", "adopt", "title", "insights", "doctor", "export", "perf"]);
const SUBCOMMAND = SUBCOMMANDS.has(ARGV_HEAD) ? ARGV_HEAD : null;
// Internal detached helpers (`cctrace __seal <job>`, `__seal-part <file>`):
// skip client/flag parsing entirely — a run spawns them, nobody types them.
const IS_SEAL = ARGV_HEAD === "__seal" || ARGV_HEAD === "__seal-part" || ARGV_HEAD === "__shapes";
// A leading client word picks who gets traced: `cctrace codex -- exec ...`.
// Omitted (or "claude") keeps the original grammar; the rest parses the same.
const CLIENT_SELECTED = !SUBCOMMAND && ARGV_HEAD in CLIENTS;
const CLIENT = CLIENTS[CLIENT_SELECTED ? ARGV_HEAD : "claude"]!;
const OWN_ARGV = CLIENT_SELECTED ? RAW_ARGV.slice(1) : RAW_ARGV;
const { values, claudeArgs } = (SUBCOMMAND || IS_SEAL) ? { values: {} as Record<string, never>, claudeArgs: [] } : parseArgvOrExit(OWN_ARGV);

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

// All cctrace terminal output funnels through termWrite: while a spawned TUI
// client owns the screen the lines buffer and flush after it exits, so a
// mid-session continuity merge or crash-guard note never corrupts the TUI.
function log(msg: string, color = C.reset) {
  termWrite(`${color}[cctrace]${C.reset} ${msg}`);
}

const CAPTURE_MODES = ["auto", "mitm", "base-url", "node"] as const;

// ---- update check ----
// The startup path only ever reads the local cache (never the network), and
// the cache refreshes in the background at most once a day — a new release
// is offered on the run after it's seen. Opt out per-run (--no-update-check)
// or permanently (CCTRACE_NO_UPDATE_CHECK=1).
const NO_UPDATE_CHECK = !!values["no-update-check"] || process.env.CCTRACE_NO_UPDATE_CHECK === "1";

/** How this install upgrades: an auto-runnable command, or instructions. */
function upgradeHint(): { cmd: string[] | null; note: string } {
  const p = import.meta.path;
  if (p.includes("node_modules")) {
    return p.includes("/.bun/") || p.includes("\\.bun\\")
      ? { cmd: ["bun", "add", "-g", `${NPM_PACKAGE}@latest`], note: "bun global install" }
      : { cmd: ["npm", "install", "-g", `${NPM_PACKAGE}@latest`], note: "npm global install" };
  }
  if (IS_COMPILED) {
    return { cmd: null, note: `compiled binary — upgrade with: git pull && make install (or npm i -g ${NPM_PACKAGE}@latest)` };
  }
  return { cmd: null, note: "source checkout — upgrade with: git pull" };
}

/** One-line y/N on stdin with a timeout; timeout and anything but y/yes = no. */
function promptYesNo(question: string, timeoutMs: number): Promise<boolean> {
  return promptLine(question, timeoutMs).then((a) => /^y(es)?$/i.test(a));
}

function promptLine(question: string, timeoutMs: number): Promise<string> {
  process.stdout.write(question);
  return new Promise((resolve) => {
    const finish = (answer: string, newline = false) => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.pause();
      if (newline) process.stdout.write("\n");
      resolve(answer);
    };
    const timer = setTimeout(() => finish("", true), timeoutMs);
    const onData = (buf: Buffer) => finish(buf.toString().trim());
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

/**
 * If the cache says a newer version exists, offer the upgrade. Interactive
 * only on a TTY and never in Claude's print mode (-p/--print — the user is
 * scripting); declining snoozes that version so it's a quiet notice, not a
 * nag. Runs the upgrade command when the install method makes it
 * unambiguous, otherwise prints the right instructions.
 */
async function maybeOfferUpdate(): Promise<void> {
  if (NO_UPDATE_CHECK) return;
  const cache = readUpdateCache(DATA_DIR);
  const latest = availableUpdate(cache);
  if (!latest || !cache) return;
  const { cmd, note } = upgradeHint();
  const interactive =
    process.stdin.isTTY && process.stdout.isTTY &&
    !claudeArgs.includes("-p") && !claudeArgs.includes("--print");
  if (!interactive || cache.snoozed === latest) {
    log(`update available: v${CCTRACE_VERSION} → v${latest} (${note})`, C.yellow);
    return;
  }
  const yes = await promptYesNo(
    `${C.yellow}[cctrace]${C.reset} update available: v${CCTRACE_VERSION} → v${latest} — upgrade now? [y/N] (10s) `,
    10_000,
  );
  if (!yes) {
    writeUpdateCache(DATA_DIR, { ...cache, snoozed: latest });
    log(`skipping v${latest} — won't ask again for this version (--no-update-check silences the notice too)`, C.dim);
    return;
  }
  if (!cmd) {
    log(note, C.yellow);
    return;
  }
  log(`running: ${cmd.join(" ")}`, C.cyan);
  const res = Bun.spawnSync(cmd, { stdout: "inherit", stderr: "inherit" });
  if (res.exitCode === 0) log(`upgraded to v${latest} — applies to your next run`, C.green);
  else log(`upgrade failed (exit ${res.exitCode}) — ${note}`, C.yellow);
}

/** Does Claude get a flag that resumes an existing session? */
function isContinuation(args: string[]): boolean {
  return args.some((a) => a === "--continue" || a === "-c" || a === "--resume" || a === "-r");
}

/** "2h ago" / "3d ago" — trace-picker age column. */
function ago(mtimeMs: number): string {
  const s = Math.max(0, (Date.now() - mtimeMs) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// Best-effort browser open, per platform. The URL is always printed too, so a
// missing opener (headless box, no xdg-open) degrades to "open it yourself".
function openBrowser(url: string) {
  const cmd =
    process.platform === "darwin" ? ["open", url] :
    process.platform === "win32" ? ["cmd", "/c", "start", "", url] :
    ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // ignored — the Live UI URL is already on screen
  }
}

// `cctrace view <target> [--html] [--port N] [--dir DIR] [--no-open]` —
// reopen a saved trace (a .jsonl[.zst|.gz] path, a session id, or a trace
// filename fragment). Default serves the UI from the live web server — no
// snapshot file, so a several-hundred-MB session can't choke the browser.
// --html writes the self-contained snapshot .html instead (shareable, works
// offline); --serve is the pre-0.13 spelling of the default, kept as a
// no-op. No proxy, no Claude spawn either way. Returns true when a server
// was started and the process must stay alive.
async function runView(args: string[]): Promise<boolean> {
  const usage = "usage: cctrace view [file.jsonl[.zst|.gz] | session-id | latest] [--tail] [--full] [--html] [--slice a..b] [--port N] [--host ADDR] [--allow-host NAME] [--dir DIR] [--no-open]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        dir: { type: "string" },
        "no-open": { type: "boolean" },
        html: { type: "boolean" },
        serve: { type: "boolean" }, // legacy alias of the default
        tail: { type: "boolean" },  // follow the trace file live (tail -f the .jsonl)
        live: { type: "boolean" },  // alias of --tail
        slice: { type: "string" },  // pair-id window: the @a..b of a slice deep link
        full: { type: "boolean" },  // every byte inline: no fold, no budget
        port: { type: "string" },
        host: { type: "string" },
        "allow-host": { type: "string", multiple: true },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] view: ${(err as Error).message}\n  ${usage}`);
    process.exit(1);
  }
  const dirs = traceDirsFor(parsed.values.dir as string | undefined);
  const logDir = dirs.readDirs;
  let target = parsed.positionals[0];
  // No target: show what's viewable instead of demanding a filename the
  // user has no way to know. On a TTY, let them pick; Enter opens the
  // newest — the answer they almost always want.
  if (!target) {
    const infos = listTraceInfos(logDir);
    // The run catalog (registry tombstones) knows about traces in OTHER
    // projects — list recent ones after this dir's, resolvable by number.
    // Re-resolve before offering: a tombstone written in another container
    // may name a path that doesn't resolve here (list nothing, never error).
    const localDirs = new Set(logDir.map((d) => resolve(d)));
    const seen = new Set<string>();
    const elsewhere: (InstanceInfo & { carrier: string })[] = [];
    for (const r of listPastRuns(DATA_DIR)) {
      if (elsewhere.length >= 8) break;
      if (!r.logFile || localDirs.has(resolve(dirname(r.logFile))) || seen.has(r.logFile)) continue;
      seen.add(r.logFile);
      const carrier = findTraceCarrier(r.logFile, r.sessionId, r.projectPath ? projectTraceDir(DATA_DIR, r.projectPath) : undefined);
      if (carrier && !localDirs.has(resolve(dirname(carrier.path)))) elsewhere.push({ ...r, carrier: carrier.path });
    }
    if (!infos.length && !elsewhere.length) {
      console.error(`[cctrace] view: no .jsonl traces in ${logDir.join(", ")}\n  ${usage}`);
      process.exit(1);
    }
    const shown = infos.slice(0, 15);
    const snip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
    if (shown.length) {
      // Identity-first rows: a timestamp filename says nothing when a dozen
      // sessions ran today. The registry stamped client/session/first-prompt
      // at capture time (0.25+); older traces get a bounded head-read.
      const byLog = new Map<string, InstanceInfo>();
      for (const r of listAllRuns(DATA_DIR)) {
        if (!r.logFile) continue;
        const key = resolve(r.logFile);
        const prev = byLog.get(key);
        if (!prev || (!prev.firstPrompt && r.firstPrompt)) byLog.set(key, r);
      }
      log(`traces in ${logDir.join(" + ")} (newest first):`, C.cyan);
      for (const [i, t] of shown.entries()) {
        const reg = byLog.get(resolve(t.path));
        const peek = reg?.client && reg?.sessionId && reg?.firstPrompt ? {} : await peekTrace(t.path);
        const client = reg?.client || peek.client || "";
        const sid = (reg?.sessionId || peek.sessionId || "").slice(0, 8);
        const prompt = titleFor(dirname(t.path), reg?.sessionId || peek.sessionId, t.base) || reg?.firstPrompt || peek.prompt || "";
        const who = prompt ? `"${snip(prompt, 46)}"` : t.base;
        console.log(
          `  ${String(i + 1).padStart(2)}  ${client.padEnd(6)} ${(sid || "-").padEnd(8)} ` +
          `${who.padEnd(48)} ${human(t.size).padStart(8)}  ${ago(t.mtimeMs)}`,
        );
      }
      if (infos.length > shown.length) console.log(`      ... ${infos.length - shown.length} more`);
    }
    if (elsewhere.length) {
      log(`recent runs elsewhere:`, C.cyan);
      const titleOf = titleLookup(DATA_DIR);
      elsewhere.forEach((r, i) => {
        const when = r.endedAt ? ago(Date.parse(r.endedAt)) : "";
        const label = `${r.project || "?"}${r.client ? ` (${r.client})` : ""}`;
        const named = titleOf(r) || r.firstPrompt;
        const who = named ? `"${snip(named, 34)}"` : basename(r.logFile);
        console.log(
          `  ${String(shown.length + i + 1).padStart(2)}  ${label.padEnd(28)} ${who.padEnd(36)} ${when}`,
        );
      });
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      log(`pick one: cctrace view <filename fragment | session-id | latest>`, C.dim);
      return false;
    }
    const answer = await promptLine(`${C.cyan}[cctrace]${C.reset} view which? [1] `, 60_000);
    if (/^q(uit)?$/i.test(answer)) return false;
    const n = /^\d+$/.test(answer) ? parseInt(answer, 10) : answer === "" ? 1 : 0;
    if (n > 0 && n <= shown.length) target = shown[n - 1]!.path;
    else if (n > shown.length && n <= shown.length + elsewhere.length) target = elsewhere[n - shown.length - 1]!.carrier;
    else if (n > 0) { console.error(`[cctrace] view: no trace #${n}`); process.exit(1); }
    else target = answer; // free-form: fragment / session id / path
  }
  try {
    refreshPricingCache(DATA_DIR).catch(() => {});
    // A view is a rendered page, so it FOLDS by default (src/fold.ts):
    // every pair of the session, with VIEW_BYTES of request bodies. --full
    // is the escape hatch — every byte, unfolded, at the reader's risk.
    const read: ViewOpts = parsed.values.full ? { tailBytes: Infinity } : { foldBytes: VIEW_BYTES };
    if (!parsed.values.html) {
      await serveView(target, dirs, {
        port: parsed.values.port ? parseInt(parsed.values.port as string, 10) : DEFAULT_PORT,
        bind: bindOptions(parsed.values as { host?: string; "allow-host"?: string[] }),
        noOpen: !!parsed.values["no-open"],
        slice: parsed.values.slice as string | undefined,
        tail: !!(parsed.values.tail || parsed.values.live),
        read,
      });
      return true;
    }
    const result = await writeView(target, logDir, { pricing: pricingCatalog(DATA_DIR) }, { slice: parsed.values.slice as string | undefined, projectPath: viewProjectRoot(dirs), read });
    log(`Rebuilt ${result.pairs.length} pairs from ${result.sources.join(", ")}`, C.cyan);
    if (result.truncated || result.folded) log(truncationNotice(result), result.folded ? C.dim : C.yellow);
    for (const w of result.warnings) log(`warning: ${w}`, C.yellow);
    log(`HTML: ${result.htmlPath}`, C.green);
    const mb = statSync(result.htmlPath).size / (1024 * 1024);
    if (mb > 100) {
      log(`snapshot is ${mb.toFixed(0)}MB — browsers struggle at this size; serve it instead: cctrace view ${target}`, C.yellow);
    }
    if (!parsed.values["no-open"]) openBrowser(result.htmlPath);
  } catch (err) {
    if (err instanceof ViewError) {
      console.error(`[cctrace] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  return false;
}

// `cctrace spec [target] [--out FILE] [--md] [--diff CATALOG.json]` — the
// observed-wire catalog: endpoints, methods, header names, body field
// shapes, SSE event types, each with sample counts and first/last-seen
// stamps. Observations with provenance, never inferred truth (no OpenAPI
// guessing); values are redacted except content-negotiation headers and
// model ids. No target = every trace in the log dir (the catalog gets
// better with more observations). --diff compares against a previously
// written catalog and prints what changed — the changelog of the wire.
async function runSpec(args: string[]) {
  const usage =
    "usage: cctrace spec [file.jsonl[.zst|.gz] | session-id | latest] [--dir DIR] [--out FILE] [--md] [--diff CATALOG.json]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        dir: { type: "string" },
        out: { type: "string" },
        md: { type: "boolean" },
        diff: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] spec: ${(err as Error).message}\n  ${usage}`);
    process.exit(1);
  }
  const logDir = traceDirsFor(parsed.values.dir as string | undefined).readDirs;
  const target = parsed.positionals[0];
  // Fold traces into the catalog ONE FILE AT A TIME — a log dir of multi-GB
  // session traces cannot be held as pairs all at once (a real dir OOM'd
  // the process, exit 137). The accumulator keeps only counters and shapes.
  const acc = createSpecAccumulator({ generator: `cctrace ${CCTRACE_VERSION}` });
  let sourceCount = 0;
  try {
    if (target) {
      const result = await resolveView(target, logDir, { tailBytes: Infinity });
      acc.add(result.pairs);
      sourceCount = result.sources.length;
    } else {
      const infos = listTraceInfos(logDir);
      if (!infos.length) {
        console.error(`[cctrace] spec: no .jsonl traces in ${logDir.join(", ")}\n  ${usage}`);
        process.exit(1);
      }
      for (const t of infos) {
        try {
          acc.add((await readTracePairs(t.path, { tailBytes: Infinity })).pairs);
          sourceCount++;
        } catch {
          // unreadable trace: the catalog is built from what opens
        }
      }
    }
  } catch (err) {
    if (err instanceof ViewError) {
      console.error(`[cctrace] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const catalog = acc.finish();
  // Summary to stderr: stdout is the artifact (pipeable).
  console.error(
    `[cctrace] spec: ${catalog.pairsScanned} pairs from ${sourceCount} trace(s) -> ` +
      `${catalog.endpoints.length} endpoints`,
  );
  if (parsed.values.diff) {
    let prev;
    try {
      prev = JSON.parse(readFileSync(parsed.values.diff as string, "utf8"));
    } catch (err) {
      console.error(`[cctrace] spec: cannot read ${parsed.values.diff}: ${(err as Error).message}`);
      process.exit(1);
    }
    if (prev && prev.format !== CATALOG_FORMAT) {
      console.error(
        `[cctrace] spec: ${parsed.values.diff} is ${prev.format || "an unknown format"}, this is ${CATALOG_FORMAT}: ` +
          `header values and streamed responses were recorded differently, so they diff with noise. Rebuild it with this version for a clean diff.`,
      );
    }
    console.log(renderSpecDiff(diffSpecCatalogs(prev, catalog)));
    return;
  }
  const text = parsed.values.md ? renderSpecMarkdown(catalog) : JSON.stringify(catalog, null, 2);
  if (parsed.values.out) {
    writeFileSync(parsed.values.out as string, text);
    log(`wrote ${parsed.values.out}`, C.green);
  } else {
    process.stdout.write(text + "\n");
  }
}

function openingPrompt(pairs: TracePair[]): string | undefined {
  for (const p of pairs) {
    const prompt = firstPromptOfPair(p);
    if (prompt) return prompt.slice(0, 120);
  }
  return undefined;
}

// The --serve half of `cctrace view`: same target resolution, but the pairs
// are seeded into the live web server instead of embedded in a file. The run
// registers in the instance registry like any live capture (mode "view"), so
// `cctrace ps` and the header switcher see it. Ctrl-C stops it.
async function serveView(target: string, dirs: TraceDirs, opts: { port: number; bind: BindOptions; noOpen: boolean; slice?: string; tail?: boolean; read?: ViewOpts }) {
  const logDir = dirs.writeDir;
  const result = await resolveView(target, dirs.readDirs, opts.read ?? {});
  if (opts.slice) result.pairs = applySlice(result.pairs, opts.slice);
  // --tail follows plain .jsonl files only: archives can't grow, and a
  // slice is a closed window — both quietly fall back to a static view.
  const tailPaths = opts.tail && !opts.slice
    ? result.sourcePaths.filter((p) => /\.jsonl$/.test(p) && !isPart(p)) // a closed part doesn't grow
    : [];
  const tailing = tailPaths.length > 0;
  if (opts.tail && !tailing) log("--tail: no plain .jsonl source to follow (archive or slice) — serving static view", C.yellow);
  log(`Rebuilt ${result.pairs.length} pairs from ${result.sources.join(", ")}` +
    (opts.slice ? ` (slice ${opts.slice})` : ""), C.cyan);
  if (result.truncated || result.folded) log(truncationNotice(result), result.folded ? C.dim : C.yellow);
  for (const w of result.warnings) log(`warning: ${w}`, C.yellow);

  const traceName = (result.sources[0] || target).replace(/\.jsonl(\.zst|\.gz)?$/, "");
  // The header names the traced repo: the marker of the store dir the trace
  // sits in, else the cwd, a legacy ./.cctrace's parent, or an explicit --dir. projectPath must be that repo root
  // too — the UI relativizes tool-call file paths against it (wsRoot).
  const projectRoot = tracedProjectRoot(result.sourcePaths, dirs);
  const viewProject = basename(projectRoot);
  const viewTrace = basename(result.sources[0] || target);
  const viewTracePath = result.sourcePaths[0] || join(logDir, viewTrace);
  // The rebuilt pairs know who produced them (0.13+ traces); older traces
  // carry no label and the header degrades to project-only.
  const client = result.pairs.findLast((p) => p.client)?.client;
  const instanceId = crypto.randomUUID();
  let instance: InstanceHandle | null = null;
  const server = createServer({
    ...await bindTo(opts),
    logDir,
    stopKind: "view",
    // A viewer holds nothing but a rendered trace: closing it from the
    // dashboard is the same as the Ctrl-C this run advertises.
    onShutdown: () => { log("Stopped from the dashboard", C.yellow); process.exit(0); },
    meta: {
      ...pageMeta(client), project: viewProject, projectPath: projectRoot,
      traceFile: viewTrace, traceRelPath: traceRelPath(projectRoot, viewTracePath),
      mode: tailing ? "tail" : "view",
      traceDiskBytes: traceSizes(result).traceDiskBytes,
      // The page repeats the terminal's truncation notice: a reader who got
      // the URL never saw the terminal.
      truncated: result.truncated,
      folded: result.folded,
      sessionTitle: titleFor(dirname(viewTracePath), mainSessionId(result.pairs, wireTables()), viewTrace) || undefined,
    },
    dataDir: DATA_DIR,
    instanceId,
    initialPairs: result.pairs,
    // The trace's size is its decoded bytes; a tailed plain file grows, so
    // re-stat those, and an archived source keeps the decoded count.
    traceSize: () => {
      if (!tailing) return traceSizes(result).traceBytes;
      let n = 0;
      for (const p of result.sourcePaths) { try { n += statSync(p).size; } catch {} }
      return n;
    },
    self: () => instance?.snapshot() ?? null,
    onPurge: (removed) => {
      const res = purgePairsById(result.sourcePaths, new Set(removed.map((p) => p.id)));
      const touched = res.rewritten.concat(res.removed);
      log(`web purge: dropped ${res.droppedCount} pair(s) from ${touched.join(", ") || "no file"}` +
        (res.skipped.length ? ` — skipped ${res.skipped.join(", ")}` : ""), C.yellow);
      return { files: touched, skippedFiles: res.skipped };
    },
  });
  instance = registerInstance(DATA_DIR, {
    id: instanceId,
    pid: process.pid,
    port: server.port,
    project: traceName,
    projectPath: projectRoot,
    logFile: resolve(viewTracePath),
    mode: "view",
    client,
    // What the trace is about, so the runs page can name this viewer.
    firstPrompt: openingPrompt(result.pairs),
    startedAt: new Date().toISOString(),
  });
  if (tailing) {
    // Follow each source from its current end — the initial load already
    // holds everything before it; the server's knownIds dedups overlap.
    for (const p of tailPaths) {
      let off = 0;
      try { off = statSync(p).size; } catch {}
      followTrace(p, off, (pairs) => { for (const pr of pairs) server.ingest(pr); });
    }
  }
  process.on("exit", () => instance?.unregister());
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  log(`Serving ${result.sources.join(", ")} at http://localhost:${server.port}/trace${tailing ? " — tailing live" : ""} — Ctrl-C to stop`, C.green);
  if (!opts.noOpen) setTimeout(() => openBrowser(`http://localhost:${server.port}/trace`), 300);
}

// `cctrace ps` — list live cctrace instances from the registry. Every
// live-mode run registers itself under <data-dir>/instances/ and heartbeats;
// stale entries must answer a port probe or they're garbage-collected, so
// what's printed is what actually serves (see instances.ts).
async function runPs(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { json: { type: "boolean" }, "data-dir": { type: "string" } },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] ps: ${(err as Error).message}\n  usage: cctrace ps [--json] [--data-dir PATH]`);
    process.exit(1);
  }
  const dataDir = parsed.values["data-dir"] ? resolve(parsed.values["data-dir"] as string) : DATA_DIR;
  const list = await listLiveInstances(dataDir, { scanPorts: SCAN_PORTS });
  if (parsed.values.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (!list.length) {
    log("No live cctrace instances", C.dim);
    return;
  }
  // Pids are namespace-local: they identify/kill runs in YOUR namespace but
  // mean nothing across containers — liveness stays heartbeat+probe.
  const rows = list.map((i) => ({
    url: `http://localhost:${i.port}/trace`,
    pid: String(i.pid),
    agent: i.agentPid ? String(i.agentPid) : "-",
    client: i.client || "-",
    project: i.project || "?",
    session: i.sessionId ? i.sessionId.slice(0, 8) : "-",
    started: i.startedAt ? new Date(i.startedAt).toLocaleTimeString() : "-",
  }));
  const w = (k: keyof (typeof rows)[0], h: string) => Math.max(h.length, ...rows.map((r) => r[k].length));
  const widths = { url: w("url", "URL"), pid: w("pid", "PID"), agent: w("agent", "AGENT"), client: w("client", "CLIENT"), project: w("project", "PROJECT"), session: w("session", "SESSION"), started: w("started", "STARTED") };
  const line = (r: Record<string, string>) =>
    `  ${r.url.padEnd(widths.url)}  ${r.pid.padEnd(widths.pid)}  ${r.agent.padEnd(widths.agent)}  ${r.client.padEnd(widths.client)}  ${r.project.padEnd(widths.project)}  ${r.session.padEnd(widths.session)}  ${r.started}`;
  console.log(C.dim + line({ url: "URL", pid: "PID", agent: "AGENT", client: "CLIENT", project: "PROJECT", session: "SESSION", started: "STARTED" }) + C.reset);
  for (const r of rows) console.log(line(r));
  // Any instance serves the same central picture — the registry is shared.
  log(`Dashboard (all runs): http://localhost:${list[0]!.port}/dashboard`, C.dim);
}

// `cctrace history` — the global run log: every traced run this data dir
// knows about (live runs + tombstones), newest first, across all projects
// and containers sharing the dir. `ps` answers "what's running"; history
// answers "what ran".
/** Where a registry entry's trace lives now, store fallback included. */
function carrierOf(r: InstanceInfo, partsOf?: ReturnType<typeof partsOnce>) {
  return r.logFile ? findTraceCarrier(r.logFile, r.sessionId, r.projectPath ? projectTraceDir(DATA_DIR, r.projectPath) : undefined, partsOf) : null;
}

async function runHistory(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { json: { type: "boolean" }, all: { type: "boolean" }, limit: { type: "string" }, "data-dir": { type: "string" } },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] history: ${(err as Error).message}\n  usage: cctrace history [--limit N | --all] [--json] [--data-dir PATH]`);
    process.exit(1);
  }
  const dataDir = parsed.values["data-dir"] ? resolve(parsed.values["data-dir"] as string) : DATA_DIR;
  const live = await listLiveInstances(dataDir, { scanPorts: SCAN_PORTS });
  const liveIds = new Set(live.map((i) => i.id).filter(Boolean));
  const past = listPastRuns(dataDir).filter((i) => !liveIds.has(i.id));
  // Global recency, not the picker's project grouping: "what did I trace
  // last" is a timeline question. A run's moment is when it was last alive.
  const seen = (i: InstanceInfo) => i.endedAt || i.startedAt || "";
  const runs = [...live.map((i) => ({ ...i, live: true })), ...past.map((i) => ({ ...i, live: false }))]
    .sort((a, b) => seen(b).localeCompare(seen(a)));
  const limit = parsed.values.all ? runs.length : Math.max(1, parseInt((parsed.values.limit as string) || "30", 10));
  const shown = runs.slice(0, limit);
  const partsOf = partsOnce();
  if (parsed.values.json) {
    console.log(JSON.stringify(shown.map((r) => ({ ...r, traceHere: !!carrierOf(r, partsOf) })), null, 2));
    return;
  }
  if (!shown.length) {
    log("No traced runs recorded yet", C.dim);
    return;
  }
  const when = (iso: string) => {
    if (!iso) return "?";
    const d = new Date(iso);
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const titleOf = titleLookup(DATA_DIR);
  const rows = shown.map((r) => ({
    when: when(seen(r)),
    state: r.live ? "live" : "-",
    client: r.client || "-",
    project: r.project || "?",
    session: r.sessionId ? r.sessionId.slice(0, 8) : "-",
    prompt: (titleOf(r) || r.firstPrompt || "").replace(/\s+/g, " ").slice(0, 48),
    // A tombstone from another container may name a trace that doesn't
    // resolve here — list it (it happened), but dimmed as not-openable.
    here: !!carrierOf(r, partsOf),
  }));
  const w = (k: "when" | "state" | "client" | "project" | "session", h: string) => Math.max(h.length, ...rows.map((r) => r[k].length));
  const widths = { when: w("when", "WHEN"), state: w("state", "STATE"), client: w("client", "CLIENT"), project: w("project", "PROJECT"), session: w("session", "SESSION") };
  const line = (r: { when: string; state: string; client: string; project: string; session: string; prompt: string }) =>
    `  ${r.when.padEnd(widths.when)}  ${r.state.padEnd(widths.state)}  ${r.client.padEnd(widths.client)}  ${r.project.padEnd(widths.project)}  ${r.session.padEnd(widths.session)}  ${r.prompt}`;
  console.log(C.dim + line({ when: "WHEN", state: "STATE", client: "CLIENT", project: "PROJECT", session: "SESSION", prompt: "PROMPT" }) + C.reset);
  for (const r of rows) console.log(r.here ? line(r) : C.dim + line(r) + C.reset);
  if (runs.length > shown.length) log(`… ${runs.length - shown.length} older run(s) — --all shows everything`, C.dim);
  log(`Open one: cctrace view <SESSION>`, C.dim);
  if (live.length) log(`Dashboard (all runs): http://localhost:${live[0]!.port}/dashboard`, C.dim);
}

// `cctrace insights` — windowed usage aggregates across every project
// sharing the data dir: the DATA layer the cctrace-insights skill reasons
// over (src/insights.ts). Fast path folds registry tombstones; --scan
// streams the window's traces for the wire truth (cache split, per-model,
// per-session, the quota percentages the client polled). Every dollar is
// an estimate and prints with ≈.
async function runInsights(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        json: { type: "boolean" },
        scan: { type: "boolean" },
        since: { type: "string" },
        "data-dir": { type: "string" },
      },
      allowPositionals: false,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] insights: ${(err as Error).message}\n  usage: cctrace insights [--since 7d] [--scan] [--json] [--data-dir PATH]`);
    process.exit(1);
  }
  const dataDir = parsed.values["data-dir"] ? resolve(parsed.values["data-dir"] as string) : DATA_DIR;
  let w;
  try {
    w = parseWindow((parsed.values.since as string) || "7d");
  } catch (err) {
    console.error(`[cctrace] insights: ${(err as Error).message}`);
    process.exit(1);
  }
  const live = await listLiveInstances(dataDir, { scanPorts: SCAN_PORTS });
  const liveIds = new Set(live.map((i) => i.id).filter(Boolean));
  const past = listPastRuns(dataDir).filter((i) => !liveIds.has(i.id));
  const runs = [...live.map((i) => ({ ...i, live: true })), ...past.map((i) => ({ ...i, live: false }))];
  const runsFold = foldRuns(runs, w, titleLookup(dataDir));

  let scan: (ReturnType<ReturnType<typeof createScanFold>["result"]> & {
    tracesScanned: number; tracesMissing: number; decodedBytes: number; damagedLines: number;
  }) | null = null;
  if (parsed.values.scan) {
    // Ambient catalog for stepCost — the exit report's own convention.
    (globalThis as { __PRICING__?: unknown }).__PRICING__ = pricingCatalog(dataDir);
    const fold = createScanFold(w, wireTables());
    // One read per distinct carrier: two runs of one session both resolve
    // to its session-<sid8> file after the exit auto-merge.
    const carriers = new Map<string, number>();
    let missing = 0;
    for (const r of runs) {
      if (!runInWindow(r, w) || !r.logFile) continue;
      const c = carrierOf(r);
      if (c) carriers.set(resolve(c.path), c.bytes);
      else missing++;
    }
    let decoded = 0;
    let damaged = 0;
    const stats: TraceParseStats = { torn: 0, invalid: 0 };
    for (const [path, bytes] of carriers) {
      if (bytes > 16 * 1024 * 1024 && !parsed.values.json) log(`scanning ${basename(path)} (${human(bytes)} on disk)…`, C.dim);
      for (const file of runFiles(path)) {
        try {
          for await (const p of tracePairs(file, stats, (n) => { decoded += n; })) fold.add(p);
        } catch {
          damaged++;
        }
      }
    }
    damaged += stats.torn;
    scan = { tracesScanned: carriers.size, tracesMissing: missing, decodedBytes: decoded, damagedLines: damaged, ...fold.result() };
  }

  const out = {
    window: { spec: w.spec, since: new Date(w.sinceMs).toISOString(), until: new Date(w.untilMs).toISOString() },
    dataDir,
    runs: runsFold,
    ...(scan ? { scan } : {}),
  };
  if (parsed.values.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  // Human summary — the skill consumes --json; this is the glance.
  const cost = (n: number | undefined) => (n && n > 0 ? `≈$${n.toFixed(2)}` : "");
  const tok = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
  const day = (iso: string) => iso.slice(5, 10);
  log(`Insights · last ${w.spec} (${day(out.window.since)} → ${day(out.window.until)}) · every project sharing ${dataDir}`, C.cyan);
  const rf = runsFold;
  let vol = `${rf.total} run(s)` + (rf.live ? ` (${rf.live} live)` : "") + ` · ${rf.withStats} with exit stats`;
  log(vol);
  const sum = Object.values(rf.byProject).reduce((a, b) => ({
    runs: 0, pairs: a.pairs + b.pairs, messages: a.messages + b.messages,
    tokensIn: a.tokensIn + b.tokensIn, tokensOut: a.tokensOut + b.tokensOut, estCostUsd: a.estCostUsd + b.estCostUsd,
  }), { runs: 0, pairs: 0, messages: 0, tokensIn: 0, tokensOut: 0, estCostUsd: 0 });
  if (sum.pairs) log(`volume    ${sum.pairs.toLocaleString()} pairs · in ${tok(sum.tokensIn)} · out ${tok(sum.tokensOut)}${sum.estCostUsd ? ` · ${cost(sum.estCostUsd)}` : ""}`);
  const projs = Object.entries(rf.byProject).sort((a, b) => b[1].estCostUsd - a[1].estCostUsd).slice(0, 5);
  if (projs.length) log(`projects  ` + projs.map(([p, b]) => `${p} ${cost(b.estCostUsd) || b.runs + " runs"}`).join(" · "));
  for (const r of rf.top.slice(0, 5)) {
    const label = (r.title || r.firstPrompt || "").replace(/\s+/g, " ").slice(0, 56);
    log(`  ${(cost(r.estCostUsd) || "?").padStart(9)}  ${(r.startedAt || "").slice(5, 16).replace("T", " ")}  ${(r.client || "?").padEnd(6)} ${(r.project || "?").padEnd(14)} ${r.sessionId ? r.sessionId.slice(0, 8) : "-"}  ${label}`, C.dim);
  }
  if (scan) {
    const u = scan.usage;
    if (u.calls) {
      const est = u.est;
      log(`cache     hit ${u.cacheHitPct == null ? "n/a" : u.cacheHitPct + "%"} · read ${tok(u.cacheRead)} · write ${tok(u.cacheWrite)} · uncached ${tok(u.input)}` +
        (est.total ? ` · ${cost(est.cacheRead)} of ${cost(est.total)} was cache reads` : ""));
      const models = Object.entries(scan.byModel).sort((a, b) => b[1].estTotal - a[1].estTotal).slice(0, 4);
      if (models.length) log(`models    ` + models.map(([m, s]) => `${m} ${cost(s.estTotal) || s.calls + " calls"}`).join(" · "));
      const q = Object.entries(scan.quota.windows);
      if (q.length) log(`quota     ` + q.map(([k, v]) => `${k}: last ${v.last}% (peak ${v.max}%)`).join(" · "));
      log(`scanned   ${scan.tracesScanned} trace(s), ${human(scan.decodedBytes)} decoded` +
        (scan.tracesMissing ? ` · ${scan.tracesMissing} run(s) whose trace is not on this machine` : "") +
        (scan.deduped ? ` · ${scan.deduped} duplicate pair(s) skipped` : ""), C.dim);
    } else {
      log(`scan found no model calls in the window`, C.dim);
    }
  } else {
    log(`(--scan reads the wire: cache split, per-model, quota · --json for the full data)`, C.dim);
  }
}

// `cctrace store` — where traces live and what they cost: the store root,
// one row per project (biggest first), plain-vs-archived counts, the total.
// The answer to "where did 73 GB go" in one screen (docs/design/store.md).
function runStore(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { json: { type: "boolean" }, "data-dir": { type: "string" } }, allowPositionals: false, strict: true });
  } catch (err) {
    console.error(`[cctrace] store: ${(err as Error).message}\n  usage: cctrace store [--json] [--data-dir PATH]`);
    process.exit(1);
  }
  const dataDir = parsed.values["data-dir"] ? resolve(parsed.values["data-dir"] as string) : DATA_DIR;
  const projects = listStoreProjects(dataDir);
  const total = projects.reduce((n, p) => n + p.bytes, 0);
  const raw = projects.reduce((n, p) => n + p.raw, 0);
  if (parsed.values.json) {
    console.log(JSON.stringify({ root: storeRoot(dataDir), bytes: total, projects }, null, 2));
    return;
  }
  log(`Store: ${storeRoot(dataDir)}`, C.cyan);
  if (!projects.length) {
    log(`Empty — the next traced run writes here. Legacy ./.cctrace dirs move in with: cctrace adopt`, C.dim);
    return;
  }
  const rows = projects.map((p) => ({
    size: human(p.bytes),
    traces: String(p.traces) + (p.raw ? ` (${p.raw} raw)` : ""),
    when: p.newestMs ? ago(p.newestMs) : "-",
    project: p.projectPath ?? p.key,
  }));
  const w = (k: "size" | "traces" | "when", h: string) => Math.max(h.length, ...rows.map((r) => r[k].length));
  const widths = { size: w("size", "SIZE"), traces: w("traces", "TRACES"), when: w("when", "NEWEST") };
  const line = (r: { size: string; traces: string; when: string; project: string }) =>
    `  ${r.size.padStart(widths.size)}  ${r.traces.padEnd(widths.traces)}  ${r.when.padEnd(widths.when)}  ${r.project}`;
  console.log(C.dim + line({ size: "SIZE", traces: "TRACES", when: "NEWEST", project: "PROJECT" }) + C.reset);
  for (const r of rows) console.log(line(r));
  log(`${human(total)} across ${projects.length} project(s)` + (raw ? ` — ${raw} plain .jsonl not yet archived: cctrace compress --all` : ""), C.cyan);
  log(`Reclaim: cctrace clean --all · cctrace compress --all · rm -rf <a project dir above>`, C.dim);
}

// `cctrace title` — the DATA side of session naming (the model work is the
// `cctrace-title` skill). No args / --json: list sessions that still need a
// title, each with its digest, for the skill to name. `set KEY "TITLE"`:
// record one. cctrace never calls a model here.
async function runTitle(args: string[]) {
  const usage = `cctrace title [target] [--dir DIR | --all] [--force] [--json]\n         cctrace title set <session-id|key> "<title>" [--dir DIR]`;

  // ---- set: write one title ----
  if (args[0] === "set") {
    const rest = args.slice(1);
    let dirFlag: string | undefined;
    const di = rest.indexOf("--dir");
    if (di !== -1) { dirFlag = rest[di + 1]; rest.splice(di, 2); }
    const key = rest[0];
    const title = cleanTitle(rest.slice(1).join(" "));
    if (!key || !title) {
      console.error(`[cctrace] title set: need a session id/key and a title\n  usage: cctrace title set <session-id|key> "<title>" [--dir DIR]`);
      process.exit(1);
    }
    const dir = traceDirsFor(dirFlag).writeDir;
    setTitle(dir, key, title, { nowIso: new Date().toISOString() });
    log(`Titled ${key.length > 12 ? key.slice(0, 8) : key}: ${title}`, C.green);
    return;
  }

  const { values: v, positionals } = parseStorageArgs("title", args, { force: { type: "boolean" }, json: { type: "boolean" } }, usage);
  const wire = wireTables();
  const target = positionals[0];
  const all: { key: string; sid: string; source: string; storeDir: string; project: string; loops: number; digest: string }[] = [];
  let skippedTotal = 0;
  await forStorageDirs(v as { dir?: string; all?: boolean }, async (logDir) => {
    const project = projectPathOf(logDir) ?? viewProjectRoot(traceDirsFor(v.dir as string | undefined));
    const { jobs, skipped } = await planTitles(logDir, logDir, wire, { force: !!v.force, onlyFile: target ? resolve(target) : undefined });
    skippedTotal += skipped;
    for (const j of jobs) all.push({ key: j.key, sid: j.sid, source: j.source, storeDir: logDir, project: basename(project), loops: j.loops, digest: j.digest });
  }, { quiet: !!v.json });

  if (v.json) {
    // The skill's input: everything it needs to name each session and write
    // the result back (cctrace title set <key> "<title>" --dir <storeDir>).
    // Bun.write awaits the full drain — process.stdout.write() of a big
    // payload to a PIPE returns on backpressure and the tail is lost when
    // the process exits (a 243 KB list truncated at the 64 KB pipe buffer).
    await Bun.write(Bun.stdout, JSON.stringify(all, null, 2) + "\n");
    return;
  }

  if (!all.length) {
    log(`Nothing to title` + (skippedTotal ? ` (${skippedTotal} session${skippedTotal > 1 ? "s" : ""} already named; --force re-lists)` : "") + `.`, C.green);
    return;
  }
  log(`${all.length} session(s) need a title` + (skippedTotal ? ` (${skippedTotal} already named)` : "") + `:`, C.cyan);
  for (const j of all) console.log(`    ${j.sid ? j.sid.slice(0, 8) : j.key}  ${C.dim}${j.loops} exchange(s), ${human(j.digest.length)} digest — ${j.project}/${j.source}${C.reset}`);
  log(`Name them with the cctrace-title skill (fans out across subagents), or --json to drive it yourself; write back with: cctrace title set <id> "<title>" --dir <store dir>`, C.dim);
}

// `cctrace doctor [target] [--json] [--show KEY] [--step ID] [--peak]
// [--thread KEY] [--dir DIR]` — context health of ONE session: what the
// main thread's latest request window is made of (system prompt sections,
// tool schemas and which were never called, harness injections recurring
// vs one-off, real user words, tool results by tool), what is duplicated
// (exact groups, near-duplicates by line overlap, the same file/command
// asked again), and the thread's timeline (peak, compactions, cache hit,
// injections by producer) — then the findings the fixed DOCTOR_RULES fire.
// cctrace computes; the cctrace-doctor skill reasons over --json and drills
// with --show. No target = this run's own trace when the caller is a traced
// child (CCTRACE_TRACE_FILE), else the newest trace in the store.
async function runDoctor(args: string[]) {
  const usage = "usage: cctrace doctor [file.jsonl[.zst|.gz] | session-id | latest] [--json] [--show KEY] [--step PAIR-ID] [--peak] [--thread KEY] [--full] [--dir DIR]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        dir: { type: "string" },
        json: { type: "boolean" },
        show: { type: "string" },
        step: { type: "string" },
        peak: { type: "boolean" },
        thread: { type: "string" },
        full: { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] doctor: ${(err as Error).message}\n  ${usage}`);
    process.exit(1);
  }
  const dirs = traceDirsFor(parsed.values.dir as string | undefined);
  const target = parsed.positionals[0] || defaultTraceTarget();
  (globalThis as { __PRICING__?: unknown }).__PRICING__ = pricingCatalog(DATA_DIR);
  let result;
  try {
    result = await resolveView(target, dirs.readDirs, parsed.values.full ? { tailBytes: Infinity } : { foldBytes: VIEW_BYTES });
  } catch (err) {
    if (err instanceof ViewError) { console.error(`[cctrace] doctor: ${err.message}`); process.exit(1); }
    throw err;
  }
  const dx = diagnoseSession(result.pairs, wireTables(), {
    step: parsed.values.step as string | undefined,
    peak: !!parsed.values.peak,
    thread: parsed.values.thread as string | undefined,
  });
  if (!dx) {
    console.error(`[cctrace] doctor: no model call to diagnose in ${result.sources.join(", ")}`);
    process.exit(1);
  }
  if (parsed.values.show) {
    const text = dx.show(parsed.values.show as string);
    if (text == null) {
      console.error(`[cctrace] doctor: no item ${parsed.values.show} in this window (keys: sys:N, sys:N/M, tool:NAME, inj:TURN, user:TURN, asst:TURN, res:TURN, dup:HASH — see --json)`);
      process.exit(1);
    }
    await writeStdout(text + (text.endsWith("\n") ? "" : "\n"));
    return;
  }
  const report = { ...dx.report, sources: result.sources, target };
  if (parsed.values.json) {
    await writeStdout(JSON.stringify(report, null, 2) + "\n");
    return;
  }
  log(`${result.pairs.length} pairs from ${result.sources.join(", ")}` + (result.folded ? " (folded read)" : ""), C.dim);
  console.log(renderDoctor(report));
  log(`Drill: cctrace doctor ${basename(target)} --show <key>   · JSON for the cctrace-doctor skill: --json`, C.dim);
}

// `cctrace export [target] [--jsonl] [--out FILE] [--dir DIR]` — the
// session as a shareable artifact, from disk: the markdown transcript
// (every human prompt and assistant answer in full, one line per tool
// call, times UTC — src/transcript.ts, the same render the live server's
// /api/session.md serves) or, with --jsonl, the merged wire pair set of
// the session (every run, deduped, viewer-only markers stripped — what
// `cctrace merge` would write). Default target as for doctor.
async function runExport(args: string[]) {
  const usage = "usage: cctrace export [file.jsonl[.zst|.gz] | session-id | latest] [--jsonl] [--out FILE] [--dir DIR]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { dir: { type: "string" }, out: { type: "string" }, jsonl: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] export: ${(err as Error).message}\n  ${usage}`);
    process.exit(1);
  }
  const dirs = traceDirsFor(parsed.values.dir as string | undefined);
  const target = parsed.positionals[0] || defaultTraceTarget();
  (globalThis as { __PRICING__?: unknown }).__PRICING__ = pricingCatalog(DATA_DIR);
  let result;
  try {
    // A transcript reads through folded bodies (session.ts is stub-aware);
    // the wire export must be the wire, so it reads every byte.
    result = await resolveView(target, dirs.readDirs, parsed.values.jsonl ? { tailBytes: Infinity } : { foldBytes: VIEW_BYTES });
  } catch (err) {
    if (err instanceof ViewError) { console.error(`[cctrace] export: ${err.message}`); process.exit(1); }
    throw err;
  }
  const outPath = parsed.values.out as string | undefined;
  const emit = (text: string) => (outPath ? Bun.write(Bun.file(outPath), text).then(() => {}) : writeStdout(text));
  if (parsed.values.jsonl) {
    const lines: string[] = [];
    for (const p of result.pairs) {
      const { prior, speculative, ...rest } = p as TracePair & { speculative?: boolean };
      for (const k of Object.keys(rest)) if (k[0] === "_") delete (rest as Record<string, unknown>)[k];
      lines.push(JSON.stringify(rest));
    }
    await emit(lines.join("\n") + "\n");
  } else {
    const wire = wireTables();
    const sid = mainSessionId(result.pairs, wire);
    const client = (result.pairs.find((p) => p.client) || {}).client;
    const md = renderTranscript(result.pairs, wire, { project: basename(tracedProjectRoot(result.sourcePaths, dirs)), client, sid });
    await emit(md.endsWith("\n") ? md : md + "\n");
  }
  if (outPath) log(`Exported ${result.pairs.length} pairs from ${result.sources.join(", ")} → ${outPath}`, C.green);
  if (result.truncated) log(truncationNotice(result), C.yellow);
}

// `cctrace perf [target] [--json | --chunks] [--dir DIR]`. Same targets as
// doctor and export; reads one pair at a time, whatever the trace weighs.
async function runPerf(args: string[]) {
  const usage = "usage: cctrace perf [file.jsonl[.zst|.gz] | session-id | latest] [--json | --chunks] [--dir DIR]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { dir: { type: "string" }, json: { type: "boolean" }, chunks: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });
    if (parsed.values.json && parsed.values.chunks) throw new Error("--json and --chunks are two different outputs");
  } catch (err) {
    console.error(`[cctrace] perf: ${(err as Error).message}\n  ${usage}`);
    process.exit(1);
  }
  const wire = wireTables();
  let target;
  try {
    target = await resolveTraceFiles(parsed.positionals[0] || defaultTraceTarget(), traceDirsFor(parsed.values.dir as string | undefined).readDirs);
  } catch (err) {
    if (err instanceof ViewError) { console.error(`[cctrace] perf: ${err.message}`); process.exit(1); }
    throw err;
  }
  if (parsed.values.chunks) {
    const rows = [CHUNK_CSV_HEADER];
    let n = 0;
    for await (const pair of targetPairs(target.files, { session: target.session, wire })) {
      const csv = chunkCsv(pair, ++n);
      if (csv) rows.push(csv);
    }
    if (rows.length === 1) console.error("[cctrace] perf: no chunk timings in this trace (recorded before 0.56, or with --perf summary or off)");
    await writeStdout(rows.join("\n") + "\n");
    return;
  }
  const report = await performanceReport(target.files, DATA_DIR, { session: target.session, wire });
  if (parsed.values.json) {
    await writeStdout(JSON.stringify({ ...report, sources: target.files.map((f) => basename(f)) }, null, 2) + "\n");
    return;
  }
  const newest = basename(target.files[target.files.length - 1]!);
  log(`${report.records} pairs from ${target.session ? `session ${target.session}, ` : ""}${newest}` +
    (target.files.length > 1 ? ` and ${target.files.length - 1} earlier file${target.files.length > 2 ? "s" : ""}` : ""), C.dim);
  await writeStdout(renderPerformance(report) + "\n");
}

/** stdout as a sink for a big payload: Bun.write awaits the full drain (a
 * process.stdout.write to a pipe loses the tail past 64 KB), and a reader
 * that closed early (`| head`) is not an error worth a stack trace. */
async function writeStdout(text: string): Promise<void> {
  try { await Bun.write(Bun.stdout, text); }
  catch (err) { if ((err as { code?: string }).code !== "EPIPE") throw err; }
}

/** The trace a target-less doctor/export means: the caller's own run when
 * it is a traced child (the identity env every proxy mode exports), else
 * the newest trace in the store dir. */
function defaultTraceTarget(): string {
  const own = process.env.CCTRACE_TRACE_FILE;
  if (own && (existsSync(own) || existsSync(own + ".zst") || existsSync(own + ".gz"))) return own;
  return "latest";
}

// `cctrace adopt [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst]
// [--yes]` — move legacy ./.cctrace dirs into the store. No DIR = the cwd's
// plus every legacy dir the registry knows that resolves here; --scan walks
// a tree; --rebase names legacy dirs mounted from another machine by that
// machine's paths; --copy leaves the sources; --zst archives plain traces on
// the way in (streamed, decode-verified). Dry-run by default.
async function runAdopt(args: string[]) {
  const usage = "cctrace adopt [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst] [--yes]";
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { scan: { type: "string", multiple: true }, rebase: { type: "string" }, copy: { type: "boolean" }, zst: { type: "boolean" }, yes: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    console.error(`[cctrace] adopt: ${(err as Error).message}\n  usage: ${usage}`);
    process.exit(1);
  }
  let rebase: Rebase | null = null;
  if (parsed.values.rebase != null) {
    rebase = parseRebase(parsed.values.rebase as string);
    if (!rebase) {
      console.error(`[cctrace] adopt: --rebase wants FROM=TO (e.g. --rebase ./mounts=/Users/me/wrk)\n  usage: ${usage}`);
      process.exit(1);
    }
    log(`Rebase: ${rebase.from} → ${rebase.to} (project paths + store keys as that host names them)`, C.dim);
  }
  const candidates = new Set<string>();
  for (const d of parsed.positionals) candidates.add(resolve(d));
  for (const root of (parsed.values.scan as string[] | undefined) ?? []) {
    log(`Scanning ${resolve(root)} for ${LEGACY_DIRNAME}/ dirs…`, C.dim);
    for (const d of scanLegacyDirs(root)) candidates.add(d);
  }
  if (!parsed.positionals.length && !parsed.values.scan) {
    candidates.add(join(process.cwd(), LEGACY_DIRNAME));
    for (const d of registryLegacyDirs(DATA_DIR)) candidates.add(d);
  }
  const plan = await planAdopt(DATA_DIR, [...candidates], { rebase, copy: !!parsed.values.copy, archive: !!parsed.values.zst });
  const verb = plan.copy ? "copy" : "move";
  if (!plan.dirs.length) {
    log(`Nothing to adopt — no legacy ${LEGACY_DIRNAME}/ dir with traces resolves here` +
      (plan.absent.length && parsed.positionals.length ? ` (checked ${plan.absent.length})` : "") +
      `. Name dirs, or --scan ROOT to walk a tree.`, C.green);
    return;
  }
  log(`${plan.dirs.length} legacy dir(s), ${plan.files} file(s), ${human(plan.bytes)} → ${storeRoot(DATA_DIR)}:`, C.cyan);
  for (const d of plan.dirs) {
    console.log(`    ${d.legacyDir}  ${C.dim}${d.moves.length} file(s), ${human(d.bytes)} → ${basename(d.targetDir)}/${C.reset}`);
    for (const sk of d.skipped) console.log(`      ${C.dim}keep ${sk.name} — ${sk.reason}${C.reset}`);
  }
  if (!parsed.values.yes) {
    log(`Would ${verb} ${plan.files} file(s) (${human(plan.bytes)})` +
      (parsed.values.zst ? "; plain traces arrive as verified .zst (30-180x smaller)" : plan.copy ? "" : "; same-disk moves are instant renames") + `. ${DRY}`, C.yellow);
    return;
  }
  const res = await applyAdopt(DATA_DIR, plan, (m, i, n) => {
    if (m.size >= 16 * 1024 * 1024) console.log(`    ${C.dim}[${i}/${n}] ${m.archive ? "archiving" : verb + "ing"} ${m.name} (${human(m.size)})${C.reset}`);
  });
  log(`${plan.copy ? "Copied" : "Moved"} ${res.moved.length} file(s), ${human(res.bytes)}` +
    (res.storedBytes !== res.bytes ? ` → ${human(res.storedBytes)} on disk (${(res.bytes / Math.max(res.storedBytes, 1)).toFixed(0)}x)` : "") +
    (res.removedDirs.length ? `; removed ${res.removedDirs.length} empty legacy dir(s)` : "") +
    (res.repointed ? `; re-pointed ${res.repointed} registry entr${res.repointed === 1 ? "y" : "ies"}` : ""), C.green);
  if (res.skipped.length) log(`Kept ${res.skipped.length} file(s): ${res.skipped.map((k) => `${k.name} (${k.reason})`).join(", ")}`, C.yellow);
  log(`Next: cctrace compress --all --yes  (archives plain traces 40-90x)`, C.dim);
}

/** Parse a storage subcommand's flags; exit(1) with usage on error. */
function parseStorageArgs(
  cmd: string,
  args: string[],
  options: Record<string, { type: "string" | "boolean" }>,
  usage: string,
) {
  try {
    return parseArgs({ args, options: { dir: { type: "string" }, all: { type: "boolean" }, yes: { type: "boolean" }, ...options }, allowPositionals: true, strict: true });
  } catch (err) {
    console.error(`[cctrace] ${cmd}: ${(err as Error).message}\n  usage: ${usage}`);
    process.exit(1);
  }
}

const DRY = `${C.yellow}dry run${C.reset} — re-run with ${C.cyan}--yes${C.reset} to apply`;

/**
 * The dir(s) a housekeeping command acts on: --dir DIR as given; --all =
 * every project dir in the store (headed per dir so the output stays
 * attributable); default = this project's store dir, plus a legacy
 * ./.cctrace when one still holds traces (headed the same way).
 */
async function forStorageDirs(v: { dir?: string; all?: boolean }, fn: (logDir: string) => void | Promise<void>, opts: { quiet?: boolean } = {}): Promise<void> {
  let dirs: string[];
  if (v.all) {
    dirs = listStoreProjects(DATA_DIR).map((p) => p.dir);
    if (!dirs.length) { if (!opts.quiet) log(`Store is empty: ${storeRoot(DATA_DIR)}`, C.dim); return; }
  } else {
    dirs = traceDirsFor(v.dir).readDirs;
  }
  for (const d of dirs) {
    // The per-project header would corrupt a --json stdout; callers that
    // emit JSON pass quiet and print their own machine-readable output.
    if (dirs.length > 1 && !opts.quiet) log(`== ${projectPathOf(d) ?? d}`, C.cyan);
    await fn(d);
  }
}

// `cctrace clean` — delete regenerable .html snapshots and 0-byte aborted
// traces. Never touches conversation data.
async function runClean(args: string[]) {
  const { values: v } = parseStorageArgs("clean", args, {}, "cctrace clean [--dir DIR | --all] [--yes]");
  await forStorageDirs(v, async (logDir) => {
    const plan = planClean(logDir);
    if (!plan.htmls.length && !plan.empties.length && !plan.tmps.length) {
      log(`Nothing to clean in ${logDir} (no .html snapshots, no empty traces, no orphaned .tmp)`, C.green);
      return;
    }
    if (plan.htmls.length) {
      log(`${plan.htmls.length} regenerable HTML snapshot(s), ${human(plan.htmls.reduce((s, f) => s + f.size, 0))} — rebuild any with 'cctrace view':`, C.cyan);
      for (const f of plan.htmls) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (plan.empties.length) {
      log(`${plan.empties.length} empty/aborted trace(s):`, C.cyan);
      for (const f of plan.empties) console.log(`    ${f.name}  ${C.dim}0 B${C.reset}`);
    }
    if (plan.tmps.length) {
      log(`${plan.tmps.length} orphaned .tmp file(s) from an interrupted merge/compress (idle > 1h):`, C.cyan);
      for (const f of plan.tmps) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (plan.kept.length) {
      log(`${plan.kept.length} .html kept — no source trace left to rebuild from:`, C.dim);
      for (const f of plan.kept) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (!v.yes) {
      log(`Would free ${human(plan.bytes)}. ${DRY}`, C.yellow);
      return;
    }
    const res = applyClean(plan);
    log(`Deleted ${res.removed.length} file(s), freed ${human(res.bytes)}`, C.green);
    if (res.skipped.length) {
      log(`Skipped ${res.skipped.length} file(s) that changed since the plan: ${res.skipped.join(", ")}`, C.yellow);
    }
  });
}

// `cctrace merge` — consolidate each session's pairs (across --continue runs)
// into one deduped session-<id>.jsonl. --prune also removes fully-merged
// source traces (never one carrying un-attributable utility pairs).
async function runMerge(args: string[]) {
  const { values: v } = parseStorageArgs("merge", args, { prune: { type: "boolean" } }, "cctrace merge [--dir DIR | --all] [--prune] [--yes]");
  await forStorageDirs(v, async (logDir) => {
    const onProgress = mergeProgressPrinter();
    const plan = await planMerge(logDir, { onProgress });
    for (const b of plan.blocked) {
      log(`Skipped ${b.outName}: ${b.reason} — merge never overwrites what it can't fully read`, C.yellow);
    }
    if (!plan.sessions.length) {
      log(`No session traces to merge in ${logDir}`, C.green);
      return;
    }
    log(`${plan.sessions.length} session(s) across ${logDir}:`, C.cyan);
    for (const s of plan.sessions) {
      const dup = s.dupes ? `, ${s.dupes} dupe(s) dropped` : "";
      const prev = s.existing ? `, ${s.existing} kept from a previous merge` : "";
      console.log(`    ${s.outName}  ${C.dim}${s.pairCount} pairs${dup}${prev} — from ${s.sources.join(", ")}${C.reset}`);
    }
    if (plan.unattributable) {
      log(`${plan.unattributable} utility pair(s) with no session id left in place`, C.dim);
    }
    if (v.prune && plan.subsumed.length) {
      log(`--prune would remove ${plan.subsumed.length} fully-merged source(s), freeing ${human(plan.subsumed.reduce((s, f) => s + f.size, 0))}:`, C.cyan);
      for (const f of plan.subsumed) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (!v.yes) {
      log(`Would write ${plan.sessions.length} merged file(s)${v.prune ? "" : " (add --prune to also drop merged sources)"}. ${DRY}`, C.yellow);
      return;
    }
    const res = applyMerge(plan, { prune: !!v.prune, onProgress });
    log(`Wrote ${res.written.length} merged session file(s)`, C.green);
    if (res.pruned.length) log(`Pruned ${res.pruned.length} source(s), freed ${human(res.bytes)}`, C.green);
    if (res.skipped.length) {
      log(`Kept ${res.skipped.length} source(s) that grew since the plan (live run?): ${res.skipped.join(", ")}`, C.yellow);
    }
  });
}

function logLive(names: string[]) {
  if (names.length) log(`Left alone, a run is recording: ${names.join(", ")}`, C.yellow);
}

/** What an apply() did not touch, and why. */
function logLeftAlone(res: { skipped: string[]; failed: FailedFile[] }) {
  if (res.skipped.length) log(`Skipped ${res.skipped.length} trace(s) that changed since the plan or hold damaged lines: ${res.skipped.join(", ")}`, C.yellow);
  for (const f of res.failed) log(`Could not process ${f.name}, left as it was: ${f.error}`, C.yellow);
}

// `cctrace compress` — zstd-archive .jsonl traces; view reads .zst (and
// legacy .gz) transparently. Session traces are mostly re-sent conversation
// prefixes, which zstd's long window compresses 40-60x where gzip got 3x.
// --older-than N limits to traces older than N days.
async function runCompress(args: string[]) {
  const { values: v } = parseStorageArgs(
    "compress", args,
    { "older-than": { type: "string" }, "keep-jsonl": { type: "boolean" } },
    "cctrace compress [--dir DIR | --all] [--older-than DAYS] [--keep-jsonl] [--yes]",
  );
  // Orphaned exit seals first (merge + archive their runs left undone), so
  // the plan below sees what is actually still plain. Applying, not
  // planning: these are the jobs their own runs already committed to.
  if (v.yes) await recoverSeals("inline");
  await forStorageDirs(v, async (logDir) => {
    const olderThan = v["older-than"] != null ? parseInt(v["older-than"] as string, 10) : undefined;
    if (olderThan != null && (isNaN(olderThan) || olderThan < 0)) {
      console.error("[cctrace] compress: --older-than needs a non-negative number of days");
      process.exit(1);
    }
    // Live runs' files (heartbeat-fresh registry entries) are never planned:
    // an idle-but-live session's trace would otherwise archive and unlink
    // under it (safe — the next append recreates it and exit unions — but
    // pointless churn, and worse with --all sweeping every project).
    const plan = planCompress(logDir, Date.now(), olderThan, liveLogFiles(DATA_DIR));
    if (!plan.files.length && !plan.upgrades.length) {
      log(`No .jsonl traces to compress in ${logDir}${olderThan != null ? ` older than ${olderThan}d` : ""}`, C.green);
      return;
    }
    if (plan.files.length) {
      log(`${plan.files.length} trace(s), ${human(plan.bytes)} to archive as .zst:`, C.cyan);
      for (const f of plan.files) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (plan.upgrades.length) {
      log(`${plan.upgrades.length} legacy .gz archive(s) to re-encode as .zst (long-window: typically 10-20x smaller):`, C.cyan);
      for (const f of plan.upgrades) console.log(`    ${f.name}  ${C.dim}${human(f.size)}${C.reset}`);
    }
    if (!v.yes) {
      log(`Would archive ${human(plan.bytes)} (session traces compress 40-60x)${v["keep-jsonl"] ? "" : "; originals removed after"}. ${DRY}`, C.yellow);
      return;
    }
    const res = await applyCompress(plan, { keepJsonl: !!v["keep-jsonl"], onProgress: compressProgressPrinter() });
    for (const a of res.archived) {
      console.log(`    ${a.name.replace(/\.gz$/, "")}.zst  ${C.dim}${human(a.before)} → ${human(a.after)}${C.reset}`);
    }
    const ratio = res.before > 0 ? (res.before / Math.max(res.after, 1)).toFixed(1) : "0";
    log(`Archived ${res.archived.length} trace(s): ${human(res.before)} → ${human(res.after)} (${ratio}x), saved ${human(res.before - res.after)}`, C.green);
    logLeftAlone(res);
  });
}

// `cctrace purge` — drop whole categories of pairs from saved traces. The
// default set (telemetry + count_tokens) is the noise: on a real large trace
// it's ~45% of rows but only ~9% of bytes, so the summary is explicit about
// rows vs disk — `compress` is the space tool, purge is the noise tool.
async function runPurge(args: string[]) {
  const usage = "cctrace purge [--dir DIR | --all] [--drop CATS] [--keep CATS] [--yes]";
  const { values: v } = parseStorageArgs(
    "purge", args,
    { drop: { type: "string" }, keep: { type: "string" } },
    usage,
  );
  await forStorageDirs(v, async (logDir) => {
    const ids = new Set(CATEGORIES.map((c) => c.id));
    const parseCats = (flag: string, raw: string): Set<string> => {
      const cats = new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
      for (const c of cats) {
        if (!ids.has(c)) {
          console.error(`[cctrace] purge: unknown category "${c}" for ${flag}\n  categories: ${[...ids].join(", ")}`);
          process.exit(1);
        }
      }
      return cats;
    };
    if (v.drop && v.keep) {
      console.error(`[cctrace] purge: --drop and --keep are mutually exclusive\n  ${usage}`);
      process.exit(1);
    }
    let drop: Set<string>;
    if (v.keep) {
      const keep = parseCats("--keep", v.keep as string);
      drop = new Set([...ids].filter((c) => !keep.has(c)));
    } else {
      // Default drop: the non-valuable bulk. external joined in 0.16 — old
      // traces carry decoded third-party payloads (npm tarballs, gh API
      // bodies); new tunnel-by-default traces only lose ~100-byte meta rows.
      drop = v.drop ? parseCats("--drop", v.drop as string) : new Set(["telemetry", "tokens", "external"]);
    }
    if (drop.has("messages")) {
      log(`dropping "messages" deletes the conversations themselves — that's the 87% of bytes the other tools preserve`, C.yellow);
    }

    const wire = wireTables();
    const categorize = (url: string, client?: string) => categorizeUrl(url, client, wire);
    const plan = planPurge(logDir, drop, categorize, liveLogFiles(DATA_DIR, Date.now(), true));
    logLive(plan.live);
    if (!plan.files.length) {
      log(`Nothing to purge in ${logDir} (no pairs in: ${[...drop].join(", ")})`, C.green);
      return;
    }
    log(`Dropping categories: ${[...drop].join(", ")}`, C.cyan);
    for (const f of plan.files) {
      const cats = Object.entries(f.dropped).map(([c, n]) => `${n} ${c}`).join(", ");
      const fate = f.empty ? "→ empty, file removed" : `keep ${f.kept}`;
      console.log(`    ${f.name}  ${C.dim}drop ${cats} (${human(f.droppedBytes)}), ${fate}${C.reset}`);
    }
    log(`${plan.droppedCount} pair(s) / ${human(plan.droppedBytes)} of raw trace lines; ${plan.keptCount} pair(s) stay`, C.cyan);
    log(`purge trims rows, not disk — messages dominate trace bytes; for space use 'cctrace compress' (40-60x)`, C.dim);
    if (!v.yes) {
      log(DRY, C.yellow);
      return;
    }
    const res = applyPurge(plan, categorize, drop);
    log(`Rewrote ${res.rewritten.length} trace(s), removed ${res.removed.length}, freed ${human(res.bytes)}`, C.green);
    logLeftAlone(res);
  });
}

// `cctrace compact` — aggressive post-hoc shrinking, body-level only (never
// deletes pairs; whole-pair deletion stays purge's job, privacy only).
// Measured design (docs/design/ideas.md #9): ~79% of trace bytes are
// messages request bodies re-sending the conversation; keeping one full
// request per thread-epoch retains everything the session view renders.
async function runCompact(args: string[]) {
  const usage = "cctrace compact [--dir DIR | --all] [--zstd] [--yes]";
  const { values: v } = parseStorageArgs("compact", args, { zstd: { type: "boolean" } }, usage);
  await forStorageDirs(v, async (logDir) => {
    const wire = wireTables();
    const categorize = (url: string, client?: string) => categorizeUrl(url, client, wire);
    const plan = planCompact(logDir, categorize, wire, liveLogFiles(DATA_DIR, Date.now(), true));
    logLive(plan.live);
    if (!plan.files.length) {
      log(`Nothing to compact in ${logDir} (no superseded request bodies, no collapsible noise)`, C.green);
      return;
    }
    log(`Compacting ${plan.files.length} trace(s) in ${logDir}:`, C.cyan);
    for (const f of plan.files) {
      const bits = [];
      if (f.stubbed) bits.push(`stub ${f.stubbed} superseded request bodies`);
      if (f.collapsed) bits.push(`collapse ${f.collapsed} noise bodies to meta`);
      console.log(`    ${f.name}  ${C.dim}${bits.join(", ")} — saves ~${human(f.savedBytes)} of ${human(f.size)}${C.reset}`);
    }
    log(`${plan.stubbed} request bodies stubbed (longest per thread-epoch kept full), ${plan.collapsed} noise bodies collapsed (first/last/largest/slowest/errors kept)`, C.cyan);
    log(`known loss: exact wire bytes of superseded requests — mid-epoch system-prompt/tool changes keep only the kept request's version, and a stubbed turn's request meta (stream/max_tokens/temperature/tools/system counts) is gone from the Sessions view + spec; rewound/edited branch tips are detected and kept full`, C.dim);
    log(`note: traces archived as .zst already compress this redundancy 30-180x — compact rarely earns its loss on an archived store`, C.dim);
    if (!v.yes) {
      log(`Would save ~${human(plan.savedBytes)} of raw trace lines${v.zstd ? ", then zstd-archive" : " (add --zstd to also archive)"}. ${DRY}`, C.yellow);
      return;
    }
    const res = applyCompact(plan, categorize, wire);
    log(`Rewrote ${res.rewritten.length} trace(s), saved ${human(res.bytes)}`, C.green);
    logLeftAlone(res);
    if (v.zstd) {
      const cplan = planCompress(logDir, Date.now(), undefined, liveLogFiles(DATA_DIR));
      if (cplan.files.length || cplan.upgrades.length) {
        const cres = await applyCompress(cplan, { keepJsonl: false, onProgress: compressProgressPrinter() });
        const ratio = cres.before > 0 ? (cres.before / Math.max(cres.after, 1)).toFixed(1) : "0";
        log(`Archived ${cres.archived.length} trace(s): ${human(cres.before)} → ${human(cres.after)} (${ratio}x)`, C.green);
        logLeftAlone(cres);
      }
    }
  });
}

// One stable data dir for every install method (source, bun link, compiled
// binary) so the MITM CA is generated once and reused. The CA is identity
// material — rotating it silently breaks any trust the user exported with
// --print-ca — so it lives in XDG *data* (~/.local/share/cctrace), not cache:
// cache dirs are fair game for cleaners. Override with --data-dir /
// CCTRACE_DATA_DIR (the pre-0.6 --cache-dir / CCTRACE_CACHE_DIR still work).
function resolveDataDir(): string {
  const v = values as { "data-dir"?: string; "cache-dir"?: string };
  const flag = v["data-dir"] || v["cache-dir"];
  if (flag) return resolve(flag);
  const env = process.env.CCTRACE_DATA_DIR || process.env.CCTRACE_CACHE_DIR;
  if (env) return resolve(env);
  const base = process.env.XDG_DATA_HOME || join(process.env.HOME || ".", ".local", "share");
  return join(base, "cctrace");
}
const DATA_DIR = resolveDataDir();
const MITM_CA_DIR = join(DATA_DIR, "mitm");

/** The trace dirs for this cwd (docs/design/store.md): --dir as given, else
 * the project's store dir to write + a legacy ./.cctrace to read. */
function traceDirsFor(dirFlag?: string): TraceDirs {
  return resolveTraceDirs({ dataDir: DATA_DIR, cwd: process.cwd(), dirFlag });
}

/** The project a view/serve of these dirs belongs to: the cwd when the
 * store is in charge; an explicit --dir's marker, its parent when it is a
 * legacy ./.cctrace, else the dir itself. */
function viewProjectRoot(dirs: TraceDirs): string {
  const d = dirs.writeDir;
  if (resolve(d) === projectTraceDir(DATA_DIR, process.cwd())) return process.cwd();
  return projectPathOf(d) ?? (basename(d) === LEGACY_DIRNAME ? dirname(d) : d);
}

/** The project a loaded trace was recorded in. A trace opened by path can
 * belong to any project, so its own store dir's marker comes before the cwd. */
function tracedProjectRoot(sourcePaths: string[], dirs: TraceDirs): string {
  const own = sourcePaths[0] ? projectPathOf(dirname(sourcePaths[0])) : null;
  return own ?? viewProjectRoot(dirs);
}

/** Progress line for a big archive step — silent for small files. */
function compressProgressPrinter(): (ev: { name: string; bytes: number }) => void {
  const SIZEABLE = 64 * 1024 * 1024;
  return (ev) => { if (ev.bytes >= SIZEABLE) log(`  compressing ${ev.name} (${human(ev.bytes)})`, C.dim); };
}

// Pre-0.6 the CA lived in XDG cache; move it once, preserving CA identity.
function migrateLegacyCa() {
  const cacheBase = process.env.XDG_CACHE_HOME || join(process.env.HOME || ".", ".cache");
  try {
    if (migrateCaDir(join(cacheBase, "cctrace", "mitm"), MITM_CA_DIR)) {
      log(`Moved MITM CA to ${MITM_CA_DIR} (data, not cache — cleaners wipe ~/.cache)`, C.dim);
    }
  } catch {
    // Fall through: ensureCerts regenerates at the new location.
  }
}

function showHelp() {
  console.log(`
${C.cyan}cctrace${C.reset} - Trace coding-agent CLI HTTP traffic (Claude Code, Codex, Grok, Kimi, opencode)

${C.yellow}USAGE:${C.reset}
  cctrace [CLIENT] [OPTIONS] [-- CLIENT_ARGS...]
  cctrace <SUBCOMMAND> [ARGS]

  Everything after ${C.cyan}--${C.reset} is passed to the traced CLI verbatim.
  CLIENT picks who gets traced: ${C.cyan}claude${C.reset} (default), ${C.cyan}codex${C.reset}, ${C.cyan}grok${C.reset}, ${C.cyan}kimi${C.reset}, ${C.cyan}opencode${C.reset}.
  Non-Claude clients always use mitm capture.
  Every run writes trace-<ts>.jsonl into the store — one dir per project
  under ~/.local/share/cctrace/traces/ (archived to .zst at exit); that file
  IS the trace; reopen it anytime with ${C.cyan}cctrace view${C.reset}.

${C.yellow}SUBCOMMANDS:${C.reset} ${C.dim}(operate on saved traces; no proxy, no client spawn)${C.reset}
  ${C.cyan}view${C.reset} [target] [--html] [--full] [--port N]
                          Reopen a saved trace in the web UI (serves it from
                          a local server; Ctrl-C stops). No target lists the
                          traces and lets you pick (Enter = newest). Target is
                          ${C.cyan}latest${C.reset}, a .jsonl[.zst|.gz] path, a session id, or a
                          trace filename fragment. The page FOLDS: every pair
                          of the session is on it, and request bodies a later
                          request re-sent (or past the page's 32 MB body
                          budget) become stubs the page can fetch back
                          (${C.cyan}--full${C.reset} embeds every byte, unfolded). ${C.cyan}--html${C.reset} writes
                          a self-contained snapshot .html instead (shareable;
                          folded, so a multi-GB session is a ~30 MB file).
  ${C.cyan}clean${C.reset}                     Delete regenerable .html snapshots + empty traces.
  ${C.cyan}merge${C.reset} [--prune]           Consolidate each session's pairs into one deduped
                          session-<id>.jsonl; --prune drops merged sources.
                          ${C.dim}A capture run does this for its own session at exit
                          (--no-auto-merge opts out); this is the whole-dir sweep.${C.reset}
  ${C.cyan}compress${C.reset} [--older-than N] [--keep-jsonl]
                          zstd-archive traces, 40-60x on session traces
                          (view reads .zst/.gz directly; upgrades old .gz).
  ${C.cyan}purge${C.reset} [--drop CATS | --keep CATS]
                          Drop categories from saved traces (default drop:
                          telemetry,tokens,external — trims rows/noise, not disk).
  ${C.cyan}compact${C.reset} [--zstd]          Fold redundant bodies in saved traces (-95%+ on real
                          sessions before Claude Code 2.1.289; its message-thread
                          continues carry only deltas and are never stubbed):
                          superseded messages request bodies become
                          stubs (the longest request per thread-epoch stays
                          full — the session view renders identically);
                          telemetry/external/bootstrap collapse to meta-only
                          except first/last/largest/slowest/errors. Loses the
                          exact wire bytes of superseded requests (per-turn
                          "what exactly was sent" diffing). Never deletes
                          pairs. --zstd archives afterwards.
  ${C.cyan}spec${C.reset} [target] [--out FILE] [--md] [--diff CATALOG.json]
                          Observed-wire catalog: endpoints, methods, header
                          names, body field shapes, SSE event types — sample
                          counts and first/last-seen on every entry, values
                          redacted (except content-negotiation headers and
                          model ids). No target scans every trace in the dir.
                          --diff against a saved catalog prints what changed
                          on the wire between two observations.
  ${C.cyan}ps${C.reset} [--json]               List live cctrace instances (URL, client, project,
                          session).
  ${C.cyan}history${C.reset} [--limit N | --all] [--json]
                          The global run log: every traced run (live + past),
                          newest first, across all projects sharing the data
                          dir. ps = what's running; history = what ran.
  ${C.cyan}perf${C.reset} [target] [--json | --chunks]
                          How fast the model calls were and what tracing them
                          cost: first output, tokens per second, gaps between
                          chunks, time spent in cctrace. target as for view;
                          default is this run, else the latest. --json has
                          every metric, --chunks one CSV row per chunk.
  ${C.cyan}insights${C.reset} [--since 7d] [--scan] [--json]
                          Windowed usage aggregates across every project:
                          runs/tokens/est cost by day, project, client, the
                          heaviest sessions. --scan streams the window's
                          traces for the wire truth — cache read/write split,
                          per-model, the quota %% the client polled. Data for
                          the cctrace-insights skill (--json).
  ${C.cyan}store${C.reset} [--json]            Where traces live and what they cost: the store
                          root, one row per project (size, traces, newest),
                          the total — and the commands that reclaim space.
  ${C.cyan}title${C.reset} [--force] [--json] · title set <id> "<title>"
                          List sessions that need a name (the spine — your
                          prompts + the agent's final answers, no tool calls,
                          no sub-agents — with each digest), for the
                          ${C.cyan}cctrace-title${C.reset} skill to name across subagents;
                          --json feeds it, title set writes one back. Titles
                          show in the dashboard, history, picker and header.
  ${C.cyan}doctor${C.reset} [target] [--json] [--show KEY] [--peak] [--step ID]
                          Context health of one session: what the latest
                          request window is made of (system prompt by
                          section, tool schemas + the ones never called,
                          harness injections recurring vs one-off, your
                          words, tool results by tool), what is duplicated
                          (exact, near, the same file/command asked again),
                          the timeline (peak, compactions, cache hit) and the
                          findings fixed rules fire. --show KEY prints the
                          text behind any item; --json feeds the
                          ${C.cyan}cctrace-doctor${C.reset} skill. No target = your own trace
                          when run inside a traced session, else the newest.
  ${C.cyan}export${C.reset} [target] [--jsonl] [--out FILE]
                          The session as an artifact: markdown transcript
                          (every prompt + answer in full, one line per tool
                          call) or --jsonl = the merged wire pair set of the
                          whole session (every run, deduped). Default target
                          as for doctor. Writes stdout unless --out.
  ${C.cyan}adopt${C.reset} [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst]
                          Move legacy ./.cctrace dirs into the store. No DIR:
                          this project's + every one the run registry knows;
                          --scan walks a tree. Same-disk moves are renames.
                          --rebase: dirs mounted from another machine under
                          FROM belong to projects at TO there (keys, markers
                          and live checks use that machine's paths).
                          --copy keeps the sources; --zst archives plain
                          traces on the way in (streamed, decode-verified).
  ${C.dim}view/spec/clean/merge/compress/purge/compact take --dir DIR (default: this${C.reset}
  ${C.dim}project's store dir); the housekeeping five also take --all (every project${C.reset}
  ${C.dim}in the store) and are dry-run by default; add ${C.reset}${C.cyan}--yes${C.reset}${C.dim} to apply.${C.reset}

${C.yellow}OPTIONS:${C.reset}
  --mode MODE        Capture mode: auto (default), mitm, base-url, node
  -s, --static       Static mode: no live server, write .jsonl + snapshot .html
  -p, --port PORT    Live UI port (default: ${DEFAULT_PORT}; walks ${DEFAULT_PORT}..${DEFAULT_PORT + PORT_WALK - 1}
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
  -h, --help         Show this help

${C.yellow}CAPTURE MODES:${C.reset}
  ${C.cyan}mitm${C.reset}      TLS-intercepting proxy. Captures ALL traffic (messages, OAuth,
            usage/credits, MCP, telemetry). Auto-generates a CA trusted via
            NODE_EXTRA_CA_CERTS + a combined bundle for subprocesses.
            ${C.dim}Default for native binaries; the only mode for non-Claude clients.${C.reset}
  ${C.cyan}base-url${C.reset}  Reverse proxy via ANTHROPIC_BASE_URL. Zero setup, but only
            sees /v1/messages (OAuth/usage bypass it). Claude only.
  ${C.cyan}node${C.reset}      Legacy fetch() injection via node --require. Only works for
            npm-installed (non-native) Claude. ${C.dim}Auto-selected for JS installs.${C.reset}

${C.yellow}EXAMPLES:${C.reset}
  cctrace                          ${C.dim}# Auto mode, capture everything${C.reset}
  cctrace --mode base-url          ${C.dim}# Lightweight, messages only, no CA${C.reset}
  cctrace -s                       ${C.dim}# Static mode (files + snapshot .html)${C.reset}
  cctrace -- --continue            ${C.dim}# Resume last Claude session, traced${C.reset}
  cctrace -- -p "explain this"     ${C.dim}# Claude print mode, traced${C.reset}
  cctrace --mode base-url -- --model opus --continue
  cctrace codex -- exec "fix tests" ${C.dim}# trace the OpenAI Codex CLI${C.reset}
  cctrace grok                      ${C.dim}# trace the Grok CLI${C.reset}
  cctrace kimi                      ${C.dim}# trace the Kimi Code CLI (Moonshot)${C.reset}
  cctrace opencode                  ${C.dim}# trace opencode (all its providers)${C.reset}
  cctrace view                      ${C.dim}# list traces, pick one (Enter = newest)${C.reset}
  cctrace view latest               ${C.dim}# reopen the newest trace directly${C.reset}
  cctrace view trace-2026-07-08     ${C.dim}# reopen a saved trace (filename fragment)${C.reset}
  cctrace view 4f9a2c1e             ${C.dim}# reopen by Claude Code session id${C.reset}
  cctrace view 4f9a2c1e --html      ${C.dim}# write a shareable snapshot .html instead${C.reset}
  cctrace view latest --slice a..b  ${C.dim}# just a slice window (the @a..b of a slice link)${C.reset}
  cctrace view latest --tail        ${C.dim}# follow a running capture's trace live (tail -f)${C.reset}
  cctrace purge --drop telemetry --yes ${C.dim}# strip telemetry rows from saved traces${C.reset}

  ${C.dim}Note: -p before "--" is cctrace's port; -p after "--" is Claude's print mode.${C.reset}
`);
}

function findClient(): string {
  const custom = values["client-path"] || values["claude-path"];
  return findClientBinary(CLIENT, custom ? resolve(custom) : undefined);
}

async function buildPreload(): Promise<string> {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

  const srcDir = dirname(import.meta.path);
  const preloadSrc = join(srcDir, "preload.ts");
  const preloadOut = join(DATA_DIR, "preload.cjs");

  if (existsSync(preloadOut)) unlinkSync(preloadOut);

  const result = await Bun.build({
    entrypoints: [preloadSrc],
    outdir: DATA_DIR,
    target: "node",
    format: "cjs",
    naming: "[name].cjs",
    minify: false,
  });

  if (!result.success) {
    throw new Error("Build failed: " + result.logs.join("\n"));
  }

  return preloadOut;
}

interface RunOpts {
  port: number;
  bind: BindOptions;
  liveMode: boolean;
  liveBodies: "folded" | "full";
  liveBodyBytes: number;
  retryMs: number;
  perf: import("./performance").PerfMode;
  /** Where this run writes: the project's store dir, or --dir. */
  logDir: string;
  /** Where continuity readers look: logDir, then a legacy ./.cctrace. */
  readDirs: string[];
  /** Leave the trace as plain .jsonl at exit (default: archive to .zst). */
  noCompress: boolean;
  logName?: string;
  logAll: boolean;
  noOpen: boolean;
  fresh: boolean;
  noAutoMerge: boolean;
  withFiles: string[];
  /** Append a trace-awareness note to the agent's system prompt (claude only). */
  informAgent?: boolean;
  /** Hosts exempted from the proxy via the child's NO_PROXY (#83). */
  bypassHosts?: string[];
}

interface LogSink {
  meter?: RunMeter;
  shapeTo?: (fn: (shape: string) => void) => void;
  onPair: (pair: TracePair) => void;
  /** A forwarded model call with no response yet — live state only. */
  onStart: (start: TraceStart) => void;
  /** Write the categorized HTML report from everything collected. */
  writeHtml: () => Promise<string>;
  summary: ReturnType<typeof createTraceSummary>;
  log: ReturnType<typeof createTraceLog>;
}

/** Run identity for the page header: the project is the cwd the client runs
 * in; `client` is who gets traced (omit when unknown, e.g. view rebuilds —
 * the UI then falls back to per-pair labels). */
function pageMeta(client?: string): PageMeta {
  const cwd = process.cwd();
  const meta: PageMeta = { project: basename(cwd) || cwd, projectPath: cwd, version: CCTRACE_VERSION };
  if (client) meta.client = client;
  if (!NO_UPDATE_CHECK) {
    const latest = availableUpdate(readUpdateCache(DATA_DIR));
    if (latest) meta.latestVersion = latest;
  }
  const pricing = pricingCatalog(DATA_DIR);
  if (pricing) meta.pricing = pricing;
  return meta;
}

/** Trace path relative to the project dir (".cctrace/trace-….jsonl") — the
 * header title's click-to-copy value. A trace outside the project (custom
 * --dir elsewhere) keeps its absolute path: a relpath would be a lie. */
function traceRelPath(projectDir: string, traceFile: string): string {
  const rel = relative(projectDir, resolve(traceFile));
  return rel && !rel.startsWith("..") ? rel : resolve(traceFile);
}

/** The current run's log paths, computed once so server + sink agree. */
function logPaths(opts: RunOpts): { logFile: string; htmlFile: string } {
  const base = opts.logName || `trace-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5)}`;
  return {
    logFile: join(opts.logDir, `${base}.jsonl`),
    htmlFile: join(opts.logDir, `${base}.html`),
  };
}

function makeLogSink(
  opts: RunOpts,
  logFile: string,
  htmlFile: string,
  ingest?: (pair: TracePair) => void,
  ingestStart?: (start: TraceStart) => void,
): LogSink {
  if (resolve(opts.logDir) === projectTraceDir(DATA_DIR, process.cwd())) ensureProjectDir(DATA_DIR, process.cwd());
  else if (!existsSync(opts.logDir)) mkdirSync(opts.logDir, { recursive: true });
  writeFileSync(logFile, "");
  log(`Log: ${logFile}`, C.blue);

  const collected: TracePair[] = [];
  const meter = opts.perf === "off" ? undefined : new RunMeter();
  // A closed part is compressed right away, by a child: archiving must not
  // sit on the event loop the traced session's proxy runs on. A child that
  // dies leaves the part plain, and the exit seal picks it up.
  const traceLog = createTraceLog(logFile, { meter, onPart: (part) => { if (!opts.noCompress) spawnDetached(["__seal-part", resolve(part)]); } });
  const summary = createTraceSummary({ wire: wireTables(), pricing: pricingCatalog(DATA_DIR) });
  let onShape: ((shape: string) => void) | undefined;

  return {
    meter,
    /** Who hears the run's shape as it grows (its registry entry). */
    shapeTo: (fn: (shape: string) => void) => { onShape = fn; },
    onPair: (pair: TracePair) => {
      // Label who produced this traffic — the one choke point every pair
      // passes through, so the file and the live UI can't disagree.
      pair.client = CLIENT.name;
      try { traceLog.append(pair); }
      catch (err) { summary.miss(err); throw err; }
      const start = meter ? Bun.nanoseconds() : 0;
      summary.add(pair);
      onShape?.(summary.shape());
      if (!opts.liveMode) collected.push(pair);
      ingest?.(pair);
      meter?.published(start);
    },
    // The live "the model is thinking now" signal. Same client label as the
    // pairs, and it never touches the trace file: a start is state, not wire
    // data — the pair that follows is the record. Static/legacy-node runs
    // have no live server, so it goes nowhere.
    onStart: (start: TraceStart) => {
      start.client = CLIENT.name;
      ingestStart?.(start);
    },
    // The snapshot merges prior-run pairs of the same Claude session (and any
    // --with files) so a --continue'd session's .html is complete on its own.
    writeHtml: async () => {
      let all = collected;
      const extra: TracePair[] = opts.withFiles.length ? await loadTraceFiles(opts.withFiles) : [];
      if (!opts.fresh) {
        const sids = new Set(collected.map((p) => extractSessionId(p, wireTables())).filter(Boolean));
        extra.push(...await loadPriorPairs(opts.readDirs, logFile, sids));
      }
      if (extra.length) {
        // known also dedupes within extra: --with files and prior-run scans
        // can hand us the same pair twice (e.g. a trace and its merge output).
        const known = new Set(collected.map((p) => p.id));
        all = [...collected];
        for (const p of extra) {
          if (!p.id || known.has(p.id)) continue;
          known.add(p.id);
          all.push(p);
        }
        all.sort((a, b) => (a.request?.timestamp || 0) - (b.request?.timestamp || 0));
      }
      const snapHtml = renderSnapshot(all, { ...pageMeta(CLIENT.name), traceFile: basename(logFile), traceRelPath: traceRelPath(process.cwd(), logFile) });
      const problem = verifySnapshot(snapHtml, all.length);
      if (problem) log(`warning: snapshot self-check failed: ${problem}`, C.yellow);
      writeFileSync(htmlFile, snapHtml);
      return htmlFile;
    },
    summary,
    log: traceLog,
  };
}

/**
 * Consolidate this run's own session(s) on the way out. A resumed session
 * fragments across one trace-*.jsonl per run; `cctrace merge` fixes that by
 * hand, and doing it at exit keeps the log dir one file per session instead
 * of a pile the user has to reason about. Scoped to the sessions this run saw
 * on the wire — a concurrent run's trace is never a source — and it only
 * fires when there IS something to consolidate: a fresh single-file session
 * leaves its trace exactly as written. Returns the merged output path when
 * this run's own log file was absorbed into it, so callers can stop pointing
 * at a file that no longer exists. Fail-soft: housekeeping never costs the
 * exit receipt or the exit code.
 */
/**
 * Progress printer for the slow merge phases. Silent for small dirs (the
 * merge finishes before anyone wonders); a sizeable file scan/parse or any
 * session write prints a line, headed once by what is going on — a huge
 * session's exit used to sit in planMerge for minutes with zero output,
 * indistinguishable from a hang.
 */
function mergeProgressPrinter(): (ev: MergeProgress) => void {
  const SIZEABLE = 16 * 1024 * 1024;
  let announced = false;
  const announce = () => {
    if (announced) return;
    announced = true;
    log("Consolidating session traces — safe to ctrl-c (atomic writes; sources kept until fully merged):", C.cyan);
  };
  return (ev) => {
    if (ev.phase === "write") {
      announce();
      log(`  writing ${ev.name} (${ev.pairs} pairs)`, C.dim);
    } else if ((ev.bytes ?? 0) >= SIZEABLE) {
      announce();
      log(`  ${ev.phase === "scan" ? "scanning" : "reading"} ${ev.name} (${human(ev.bytes!)})`, C.dim);
    }
  };
}

interface AutoMergeOutcome {
  /** The session file this run's own trace was absorbed into (and pruned
   * from), if any — the receipt/tombstone must point there instead. */
  absorbedInto: string | null;
  /** Every session file the merge wrote, with the archive the plan saw
   * (null = none) — each plain file is a verified union of THAT archive, so
   * the exit archive step may overwrite it while it is still that one. */
  written: { path: string; priorArchive: ArchiveStamp | null }[];
}

async function autoMergeOnExit(opts: RunOpts, logFile: string, sids: Set<string>): Promise<AutoMergeOutcome> {
  const none: AutoMergeOutcome = { absorbedInto: null, written: [] };
  try {
    if (!sids.size) return none;
    const onProgress = mergeProgressPrinter();
    const plan = await planMerge(opts.logDir, { sessionIds: sids, fragmentedOnly: true, onProgress });
    for (const b of plan.blocked) log(`Auto-merge skipped ${b.outName}: ${b.reason}`, C.dim);
    if (!plan.sessions.length) return none;
    const res = applyMerge(plan, { prune: true, onProgress });
    if (!res.written.length) return none;
    const sources = new Set(plan.sessions.flatMap((s) => s.sources));
    log(`Merged ${sources.size} trace file(s) → ${res.written.join(", ")}`, C.cyan);
    if (res.skipped.length) log(`Kept ${res.skipped.length} source(s) that grew mid-merge: ${res.skipped.join(", ")}`, C.dim);
    const written = plan.sessions.filter((s) => res.written.includes(s.outName)).map((s) => ({ path: s.outPath, priorArchive: s.priorArchive }));
    if (!res.pruned.includes(basename(logFile))) return { absorbedInto: null, written };
    const absorbed = plan.sessions.find((s) => s.sources.includes(basename(logFile)));
    return { absorbedInto: absorbed ? absorbed.outPath : null, written };
  } catch (err) {
    log(`Auto-merge skipped: ${err instanceof Error ? err.message : String(err)}`, C.dim);
    return none;
  }
}

type CompressProgress = ReturnType<typeof compressProgressPrinter>;

/**
 * Archive one plain trace to `.zst` (union path if an archive already
 * exists, decode-verified before the plain source goes). Returns the
 * archive path, or null when nothing was archived.
 */
async function restFile(path: string, supersedesArchive: ArchiveStamp | null | undefined, onProgress: CompressProgress): Promise<string | null> {
  // Two attempts: a pair can still land during the first pass (a tunnel
  // closing as the child dies logs its meta pair late), which the archive
  // step detects and refuses to seal; by the second pass the writers are
  // done.
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await archiveTrace(path, { supersedesArchive, onProgress });
    if (res.archived.length) {
      const a = res.archived[0]!;
      log(`Archived ${basename(path)} → ${basename(path)}.zst (${human(a.before)} → ${human(a.after)})`, C.dim);
      return `${path}.zst`;
    }
    if (res.failed.length) {
      log(`Left ${basename(path)} uncompressed: ${res.failed[0]!.error} — cctrace compress catches it`, C.yellow);
      return null;
    }
    if (!res.skipped.length) return null; // nothing to do (empty / not a .jsonl)
    if (attempt === 1) log(`Left ${basename(path)} uncompressed (still being written, or damaged lines) — cctrace compress catches it`, C.dim);
  }
  return null;
}

/**
 * Sweep the project dir for what killed runs and killed helpers left
 * behind: plain traces nobody live claims (idle > a day), and the `.tmp`
 * of an archive that died mid-write (idle > an hour).
 */
async function sweepLeftovers(opts: RunOpts, traceFile: string, onProgress: CompressProgress): Promise<void> {
  try {
    const exclude = liveLogFiles(DATA_DIR);
    exclude.add(resolve(traceFile));
    const plan = planStaleSweep(opts.logDir, exclude);
    if (plan.files.length) {
      const res = await applyCompress(plan, { keepJsonl: false, onProgress });
      if (res.archived.length) log(`Archived ${res.archived.length} leftover trace(s) from earlier runs (${human(res.before)} → ${human(res.after)})`, C.dim);
    }
    const tmps = sweepOrphanTmps(opts.logDir);
    if (tmps.length) log(`Removed ${tmps.length} orphaned .tmp of an interrupted archive: ${tmps.join(", ")}`, C.dim);
  } catch (err) {
    log(`Leftover sweep skipped: ${err instanceof Error ? err.message : String(err)}`, C.dim);
  }
}

/**
 * The exit housekeeping — archive this run's trace, merge its session,
 * archive the merge outputs, sweep the dir's leftovers — as one unit,
 * given the session ids this run saw. Returns the final trace path. Runs
 * inline OR in the detached seal helper; both call this.
 *
 * ARCHIVE FIRST. The helper lives exactly as long as the terminal or
 * container the run lived in, and that routinely goes away within a minute
 * of the prompt returning. The archive is one streamed pass over the run's
 * own file (seconds); the merge scan decompresses every archive in the
 * project dir looking for the session ids (measured 96 s on a 73-file
 * dir). Merge-first lost that race nearly every time — 56 of 58 seal jobs
 * in a real data dir were orphaned with their trace still plain, 33 GB of
 * it — so the space win is banked before the slow part starts. The merge
 * reads the fresh `.zst` as a source like any other.
 */
async function sealTrace(opts: RunOpts, logFile: string, sids: Set<string>, extraFiles: string[] = []): Promise<string> {
  let traceFile = logFile;
  const onProgress = compressProgressPrinter();
  // Parts still plain: closed moments ago, or their helper died.
  const parts = runFiles(logFile).filter(isPart);
  for (const f of [...extraFiles.flatMap((f) => runFiles(f)), ...parts].filter((f) => f.endsWith(".jsonl"))) {
    if (opts.noCompress || !existsSync(f)) continue;
    try { await restFile(f, undefined, onProgress); } catch { /* the sweep gets it later */ }
  }
  // A recovered job may find its trace already archived (a manual compress
  // ran in between): carry on from the archive, don't report it missing.
  if (!existsSync(logFile) && existsSync(`${logFile}.zst`)) traceFile = `${logFile}.zst`;
  else if (!opts.noCompress) {
    try { traceFile = (await restFile(logFile, undefined, onProgress)) ?? logFile; }
    catch (err) { log(`Archive skipped: ${err instanceof Error ? err.message : String(err)}`, C.dim); }
  }
  if (!opts.fresh && !opts.noAutoMerge) {
    const merged = await autoMergeOnExit(opts, traceFile, sids);
    if (merged.absorbedInto) traceFile = merged.absorbedInto;
    if (!opts.noCompress) {
      for (const w of merged.written) {
        try {
          const out = await restFile(w.path, w.priorArchive, onProgress);
          if (out && resolve(w.path) === resolve(traceFile)) traceFile = out;
        } catch (err) { log(`Archive skipped: ${err instanceof Error ? err.message : String(err)}`, C.dim); }
      }
    }
  }
  if (!opts.noCompress) await sweepLeftovers(opts, traceFile, onProgress);
  return traceFile;
}

// The seal job the parent hands a detached helper (`cctrace __seal <file>`):
// enough to finish the housekeeping and re-point the run's tombstone,
// nothing the helper can't re-derive from disk.
interface SealJob {
  dataDir: string;
  runId?: string;
  logFile: string;
  logDir: string;
  readDirs: string[];
  noCompress: boolean;
  fresh: boolean;
  noAutoMerge: boolean;
  sids: string[];
  /** Other runs' traces folded into this job by recovery (same project
   * dir): archived first, alongside logFile; their sids are in `sids`. */
  extraFiles?: string[];
  /** Times recovery has re-run this job. A helper that keeps dying (a
   * crash no try/catch sees) must not be re-spawned forever. */
  attempts?: number;
}

/** After this many recoveries the job is dropped — its trace is still on
 * disk in whatever state the last attempt left it; `cctrace compress`
 * archives what is plain. */
const SEAL_MAX_ATTEMPTS = 3;

/**
 * The detached seal helper. Finishes merge/archive/sweep for a run whose
 * parent already exited, then re-points that run's tombstone at where the
 * trace ended up. Quiet (its parent already printed the receipt); disk
 * only, no network. Never throws out — housekeeping is best-effort.
 */
async function runSealJobs(jobPaths: string[]): Promise<void> {
  // Heartbeat: a job's mtime says "a helper is on this". One that stops
  // moving is an orphan — the next live run re-spawns it (recoverSeals).
  // Every job still queued is touched, not just the one in progress, or a
  // long first job would make the rest look orphaned mid-queue.
  const pending = new Set(jobPaths);
  const touch = () => { const t = new Date(); for (const p of pending) { try { utimesSync(p, t, t); } catch { /* gone */ } } };
  touch();
  const beat = setInterval(touch, SEAL_HEARTBEAT_MS);
  for (const jobPath of jobPaths) {
    let job: SealJob | null = null;
    try { job = JSON.parse(readFileSync(jobPath, "utf8")); } catch { /* unreadable: drop it */ }
    if (job) {
      try {
        const opts = { logDir: job.logDir, readDirs: job.readDirs, noCompress: job.noCompress, fresh: job.fresh, noAutoMerge: job.noAutoMerge } as RunOpts;
        const finalPath = await sealTrace(opts, job.logFile, new Set(job.sids), job.extraFiles ?? []);
        if (job.runId && resolve(finalPath) !== resolve(job.logFile)) {
          patchEntry(job.dataDir, job.runId, { logFile: resolve(finalPath) });
        }
      } catch { /* best-effort */ }
    }
    pending.delete(jobPath);
    try { unlinkSync(jobPath); } catch { /* ignore */ }
  }
  clearInterval(beat);
}

/** How often the seal helper touches its job file. */
const SEAL_HEARTBEAT_MS = 30_000;

/** Hand a seal job to a helper that outlives this process AND its
 * terminal session (setsid via `detached`): closing the tab that ran the
 * session must not kill the archive. A container being torn down still
 * does — that is what recoverSeals is for. */
function spawnSealHelper(jobPaths: string[]): void {
  spawnDetached(["__seal", ...jobPaths]); // if it fails, the job stays on disk and recoverSeals re-spawns it
}

/** Run a cctrace helper that this process neither waits for nor hears from. */
function spawnDetached(argv: string[]): void {
  const [cmd, ...args] = selfExecArgv(argv);
  const proc = spawn(cmd!, args, { detached: true, stdio: "ignore" });
  proc.on("error", () => { /* what it was to do is still on disk */ });
  proc.unref();
}

/**
 * Fold the stale jobs that share a project dir into one: the merge scan
 * is per dir (it decompresses every archive there looking for session
 * ids), so N orphans from one project must cost one scan, not N. The
 * newest job keeps its identity (runId, logFile — its tombstone gets
 * re-pointed); the others contribute their trace (archived first, like
 * the own file) and their sids, and are unlinked once the folded job is
 * on disk. A tombstone whose job was folded still opens: findTraceCarrier
 * resolves the .zst / session-file forms at read time.
 */
function foldSealJobs(jobPaths: string[]): string[] {
  const groups = new Map<string, { path: string; job: SealJob }[]>();
  const out: string[] = [];
  for (const path of jobPaths) {
    let job: SealJob;
    try { job = JSON.parse(readFileSync(path, "utf8")); } catch { out.push(path); continue; } // unreadable: the helper drops it
    const key = resolve(job.logDir);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({ path, job });
  }
  for (const entries of groups.values()) {
    if (entries.length === 1) { out.push(entries[0]!.path); continue; }
    entries.sort((a, b) => basename(b.job.logFile).localeCompare(basename(a.job.logFile))); // newest trace first
    const lead = entries[0]!;
    const sids = new Set<string>();
    const extra: string[] = [];
    for (const e of entries) {
      for (const s of e.job.sids) sids.add(s);
      for (const f of e.job.extraFiles ?? []) extra.push(f);
      if (e !== lead) extra.push(e.job.logFile);
    }
    const attempts = Math.max(...entries.map((e) => e.job.attempts ?? 0));
    const folded: SealJob = { ...lead.job, sids: [...sids], extraFiles: [...new Set(extra)], attempts };
    const foldedPath = join(dirname(lead.path), `seal-recover-${lead.job.runId ?? process.pid}-${Date.now()}.json`);
    try {
      writeFileSync(foldedPath, JSON.stringify(folded));
      for (const e of entries) { try { unlinkSync(e.path); } catch { /* ignore */ } }
      out.push(foldedPath);
    } catch {
      for (const e of entries) out.push(e.path); // couldn't fold: run them as they are
    }
  }
  return out;
}

/**
 * Finish the exit seals whose helper died before it was done: every
 * `seal-*.json` in the data dir idle longer than SEAL_JOB_IDLE_MS, folded
 * per project dir. A live run hands them to ONE detached helper that works
 * through them in order (its own startup stays instant); `cctrace compress
 * --yes` runs them inline. Each job is touched first so two starters in
 * the same window don't both claim it. Best-effort, quiet when there is
 * nothing to do.
 */
async function recoverSeals(mode: "detached" | "inline"): Promise<number> {
  const all = staleSealJobs(DATA_DIR);
  if (!all.length) return 0;
  // Claim = count the attempt and rewrite (which also moves the mtime).
  // A job past its attempts is dropped here, with a line saying so.
  const stale: string[] = [];
  for (const j of all) {
    let job: SealJob | null = null;
    try { job = JSON.parse(readFileSync(j, "utf8")); } catch { /* unreadable: the helper drops it */ }
    const attempts = (job?.attempts ?? 0) + 1;
    if (attempts > SEAL_MAX_ATTEMPTS) {
      log(`Giving up on the exit seal of ${job ? basename(job.logFile) : basename(j)} after ${SEAL_MAX_ATTEMPTS} attempts — cctrace compress archives whatever it left plain`, C.yellow);
      try { unlinkSync(j); } catch { /* ignore */ }
      continue;
    }
    try { if (job) writeFileSync(j, JSON.stringify({ ...job, attempts })); else { const t = new Date(); utimesSync(j, t, t); } } catch { /* claimed by someone else */ }
    stale.push(j);
  }
  if (!stale.length) return 0;
  const jobs = foldSealJobs(stale);
  if (mode === "detached") {
    log(`Finishing ${stale.length} interrupted exit seal(s) from earlier runs in the background`, C.dim);
    try { spawnSealHelper(jobs); } catch { /* next time */ }
    return stale.length;
  }
  log(`Finishing ${stale.length} interrupted exit seal(s) from earlier runs (${jobs.length} project dir(s))`, C.cyan);
  for (const j of jobs) {
    try {
      const job = JSON.parse(readFileSync(j, "utf8")) as SealJob;
      log(`  ${basename(job.logFile)}${job.extraFiles?.length ? ` +${job.extraFiles.length} more` : ""} in ${job.logDir}`, C.dim);
    } catch { /* unreadable: the helper drops it */ }
    await runSealJobs([j]);
  }
  return stale.length;
}

function spawnClaudeWithCapturer(claudePath: string, claudeArgs: string[], capturer: Capturer, opts: RunOpts, logFile: string, identityEnv: Record<string, string>, onFinalize?: () => Promise<string>, onAgentPid?: (pid: number) => void, summary?: ReturnType<typeof createTraceSummary>, onTraceMoved?: (path: string) => void, onStats?: (stats: TraceStats) => void, runId?: string) {
  // The proxy must outlive any single failed connection: if this process dies,
  // Claude's HTTPS_PROXY dies with it and the live session is severed. Bun's
  // stream internals can throw from native callbacks (observed: process-fatal
  // TypeError when a proxied SSE connection dropped mid-stream) — log the pair
  // as lost and keep serving.
  const survive = (kind: string) => (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`${kind}: ${msg} — capture continues`, C.yellow);
  };
  process.on("uncaughtException", survive("Uncaught exception"));
  process.on("unhandledRejection", survive("Unhandled rejection"));

  log(`Capture: ${capturer.label}`, C.cyan);
  console.log("");

  const childEnv = {
    ...(process.env as Record<string, string>),
    ...(requiredProxy() ? PINNED_CLIENT_ENV : {}),
    ...capturer.env,
    ...bypassHostEnv(opts.bypassHosts ?? []),
    ...identityEnv,
  };
  if (opts.bypassHosts?.length) {
    log(`Bypassing the proxy (direct, normal non-proxy behavior): ${opts.bypassHosts.join(", ")}`, C.dim);
  }
  const child: ChildProcess = spawn(claudePath, claudeArgs, {
    env: childEnv,
    stdio: "inherit",
    cwd: process.cwd(),
  });
  // The client owns the terminal from here to exit (TUI repaints the whole
  // screen; -p writes the result to stdout) — cctrace stays silent, buffering
  // anything it would have said and flushing once the screen is ours again.
  muteTerm();
  if (child.pid && onAgentPid) onAgentPid(child.pid);

  child.on("error", (err) => {
    for (const line of unmuteTerm()) console.log(line);
    capturer.stop();
    log(`Error: ${err.message}`, C.yellow);
    process.exit(1);
  });

  const startedAt = Date.now();
  child.on("exit", async (code, signal) => {
    await capturer.flush();
    for (const line of unmuteTerm()) console.log(line);
    // The close-out: what got traced (count, categories, wall-clock, disk),
    // whose session, how many tokens and dollars, what failed — the receipt
    // for the run, not just a pair count.
    if (summary) {
      let sizeBytes = 0;
      try { sizeBytes = runDiskBytes(logFile); } catch {}
      const sum = summary.summary({
        sizeBytes, durationMs: Date.now() - startedAt,
      });
      log(sum.traced, C.green);
      if (sum.session) log(sum.session, C.cyan);
      if (sum.errors) log(sum.errors, C.yellow);
      if (sum.missed) log(sum.missed, C.yellow);
      // Stamp the numbers into the registry entry BEFORE the tombstone
      // writes — the dashboard's per-run stats come from here, never from
      // re-reading traces.
      onStats?.(sum.stats);
    } else {
      log(`Traced ${capturer.pairCount()} request/response pairs`, C.green);
    }
    capturer.stop();
    // The session ids this run saw, retained by the incremental summary.
    const sids = summary?.sessionIds() ?? new Set<string>();

    // Fold + archive is bounded but not instant (a resumed session unions
    // its whole history, then re-compresses). The plain trace is already
    // complete and safe on disk, so DON'T make the shell wait: hand the
    // seal to a detached helper and return now. Static mode's deliverable
    // is the in-memory snapshot, so it seals inline. CCTRACE_SYNC_SEAL=1
    // (and any run without a resolvable self-exec) also stays inline.
    let traceFile = logFile;
    const canDetach = !onFinalize && !process.env.CCTRACE_SYNC_SEAL && (sids.size > 0 || !opts.noCompress);
    let detached = false;
    if (canDetach) {
      try {
        const job: SealJob = { dataDir: DATA_DIR, runId, logFile: resolve(logFile), logDir: opts.logDir, readDirs: opts.readDirs, noCompress: opts.noCompress, fresh: opts.fresh, noAutoMerge: opts.noAutoMerge, sids: [...sids] };
        const jobPath = join(DATA_DIR, `seal-${runId ?? process.pid}-${startedAt}.json`);
        writeFileSync(jobPath, JSON.stringify(job));
        spawnSealHelper([jobPath]);
        detached = true;
        log(`Sealing in the background (merge + archive) — reopen anytime: cctrace view ${basename(logFile).replace(/\.jsonl$/, "")}`, C.dim);
      } catch {
        detached = false; // spawn failed: fall through to inline
      }
    }
    if (!detached) {
      traceFile = await sealTrace(opts, logFile, sids);
      if (resolve(traceFile) !== resolve(logFile)) onTraceMoved?.(resolve(traceFile));
    }
    if (onFinalize) {
      // Static mode: the self-contained snapshot is the deliverable.
      const htmlFile = await onFinalize();
      log(`HTML: ${htmlFile}`, C.green);
      if (!opts.noOpen) openBrowser(htmlFile);
    } else {
      log(`Reopen anytime: cctrace view ${traceFile}`, C.dim);
    }
    if (signal) log(`Terminated: ${signal}`, C.yellow);
    else if (code === 0) log("Session complete", C.green);
    process.exit(code ?? 0);
  });

  let shuttingDown = false;
  const handleSignal = (sig: string) => {
    // Already stopping: a repeat is noise — except SIGKILL, the escalation
    // for a child that ignored the polite ask (the dashboard's force stop,
    // the terminal's second Ctrl-C).
    if (shuttingDown && sig !== "SIGKILL") return;
    shuttingDown = true;
    child.kill(sig as NodeJS.Signals);
  };
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  // The dashboard's stop button ends the run through this same door: the
  // child goes first, then its exit runs the normal close-out (flush,
  // receipt, seal). Stopping from the page therefore costs no trace.
  return { stop: handleSignal };
}

async function runProxyCapture(mode: CaptureMode, claudePath: string, claudeArgs: string[], opts: RunOpts) {
  const { logFile, htmlFile } = logPaths(opts);
  let ingest: ((pair: TracePair) => void) | undefined;
  let ingestStart: ((start: TraceStart) => void) | undefined;
  let ownLog: LogSink["log"] | undefined;
  let liveInstance: InstanceHandle | null = null;
  // --continue/--resume: the resumed session id isn't on the wire until the
  // first request, but we can GUESS it now — an explicit `--resume <id>`
  // names it, and --continue almost always means the newest prior session in
  // this log dir. The server preloads the guess so the UI opens populated,
  // then confirms or evicts it on the first live pair.
  let speculateSid: string | undefined;
  if (opts.liveMode && CLIENT.name === "claude" && !opts.fresh && isContinuation(claudeArgs)) {
    const ri = claudeArgs.findIndex((a) => a === "--resume" || a === "-r");
    const resumeArg = ri >= 0 ? claudeArgs[ri + 1] : undefined;
    if (resumeArg && /^[0-9a-f][0-9a-f-]{6,}$/i.test(resumeArg)) speculateSid = resumeArg;
    else speculateSid = (await newestPriorSessionId(opts.readDirs, logFile))?.sid;
  }
  // The run's identity: the live-instance registry entry, the /api/pair
  // auth token, and the id the background seal job patches at exit. Declared
  // outside the live block on purpose — the spawn call below needs it too
  // (0.42.0 shadowed it inside the block: ReferenceError on every live run).
  const instanceId = crypto.randomUUID();
  // Set when the client is spawned: how a dashboard stop reaches the child.
  let stopRun: ((sig: string) => void) | null = null;
  if (opts.liveMode) {
    // Register in the live-instance registry so `cctrace ps` and the UI's
    // instance switcher can find concurrent runs. The session id joins the
    // entry once Claude's first request reveals it on the wire. The id is
    // the run's identity for cross-instance probes — pids can't be, they
    // collide across containers sharing the data dir.
    let instance: InstanceHandle | null = null;
    const server = createServer({
      ...await bindTo(opts),
      logDir: opts.logDir,
      readDirs: opts.readDirs,
      stopKind: "run",
      // Stop from the dashboard = Ctrl-C from the terminal: the traced child
      // takes the signal and its exit runs the full close-out, so stopping
      // from the page never costs a trace. stopRun is set once the client is
      // spawned; before that there is nothing to stop but this process.
      onShutdown: ({ force }) => {
        log(`Stop requested from the dashboard — ending the traced session${force ? " (force)" : ""}`, C.yellow);
        if (stopRun) stopRun(force ? "SIGKILL" : "SIGTERM");
        else process.exit(0);
      },
      logFile,
      noHistory: opts.fresh,
      liveBodies: opts.liveBodies,
      liveBodyBytes: opts.liveBodyBytes,
      readPair: (id) => ownLog?.read(id) ?? Promise.resolve(null),
      pairFile: (id) => ownLog?.fileOf(id) ?? logFile,
      withFiles: opts.withFiles,
      speculate: speculateSid,
      meta: { ...pageMeta(CLIENT.name), traceFile: basename(logFile), traceRelPath: traceRelPath(process.cwd(), logFile) },
      traceSize: () => ownLog?.size() ?? 0,
      dataDir: DATA_DIR,
      instanceId,
      self: () => instance?.snapshot() ?? null,
      onSession: (sid) => instance?.update({ sessionId: sid }),
      onPrompt: (p) => instance?.update({ firstPrompt: p }),
      onPurge: (removed) => {
        // A pair belongs to this run's log file unless it was merged from a
        // prior trace (pair.prior = basename in the log dir) or an explicit
        // --with file (basename of an arbitrary path).
        const withByBase = new Map(opts.withFiles.map((f) => [basename(f), resolve(f)]));
        // A prior basename lives in whichever read dir holds it (the store
        // dir, or a legacy ./.cctrace) — first hit wins, store first.
        const priorPath = (name: string) => opts.readDirs.map((d) => join(d, name)).find((f) => existsSync(f)) ?? join(opts.logDir, name);
        const files = new Set<string>();
        for (const p of removed) {
          files.add(p.prior ? withByBase.get(p.prior) ?? priorPath(p.prior) : ownLog?.fileOf(p.id) ?? logFile);
        }
        // A part that is being compressed right now would come back whole
        // from its archive: say it was skipped, don't half-delete.
        const busy = [...files].filter((f) => isPart(f) && f.endsWith(".jsonl") && !opts.noCompress);
        for (const f of busy) files.delete(f);
        const res = purgePairsById([...files], new Set(removed.map((p) => p.id)));
        res.skipped.push(...busy.map((f) => basename(f)));
        const touched = res.rewritten.concat(res.removed);
        log(`web purge: dropped ${res.droppedCount} pair(s) from ${touched.join(", ") || "no file"}` +
          (res.skipped.length ? ` — skipped ${res.skipped.join(", ")}` : ""), C.yellow);
        return { files: touched, skippedFiles: res.skipped };
      },
    });
    ingest = server.ingest;
    ingestStart = server.ingestStart;
    instance = registerInstance(DATA_DIR, {
      id: instanceId,
      pid: process.pid,
      port: server.port,
      project: pageMeta().project || "",
      projectPath: pageMeta().projectPath || "",
      // Absolute: the tombstone catalog is read from other projects' cwds.
      logFile: resolve(logFile),
      mode,
      client: CLIENT.name,
      startedAt: new Date().toISOString(),
    });
    liveInstance = instance;
    // Earlier runs whose exit seal died with their container: finish them
    // now, off the hot path. Cheap when there are none (one readdir).
    void recoverSeals("detached");
    // Capture runs leave a tombstone, not a deletion: the finished run stays
    // findable (view picker's "recent runs elsewhere", future trace library).
    process.on("exit", () => instance?.tombstone());
    log(`Live UI: http://localhost:${server.port}/trace`, C.green);
    log(`Dashboard (all runs): http://localhost:${server.port}/dashboard`, C.dim);
    if (!opts.noOpen) {
      setTimeout(() => openBrowser(`http://localhost:${server.port}/trace`), 500);
    }
  }

  const sink = makeLogSink(opts, logFile, htmlFile, ingest, ingestStart);
  ownLog = sink.log;
  sink.shapeTo?.((shape) => liveInstance?.note({ shape }));
  const targetHost = process.env.ANTHROPIC_BASE_URL
    ? new URL(process.env.ANTHROPIC_BASE_URL).host
    : "api.anthropic.com";

  // Source runs used to keep the CA under the repo's .cache/ — that key can
  // forge Anthropic certs, so don't leave it behind as silent archaeology.
  const legacyCaDir = join(dirname(import.meta.path), "..", ".cache", "mitm");
  if (mode === "mitm" && legacyCaDir !== MITM_CA_DIR && existsSync(legacyCaDir)) {
    log(`Legacy CA cache at ${legacyCaDir} is no longer used — safe to delete`, C.yellow);
  }
  if (mode === "mitm") migrateLegacyCa();

  // Tunnel-by-default: only the include-list gets decrypted. The traced
  // client's wire table + base-url env overrides + --intercept-host extras;
  // everything else passes through as a byte-counted opaque tunnel.
  const interceptHosts = buildInterceptSet(CLIENT.wire, {
    env: process.env,
    extraHosts: [
      ...((values["intercept-host"] as string[] | undefined) || []),
      // The client's own config can route model calls to a custom host
      // (codex model_providers base_url) — enroll those automatically, or
      // the trace shows an empty Messages view behind a custom provider.
      ...(CLIENT.configHosts?.(process.env) || []),
    ],
  });
  const capturer = await createCapturer(mode, {
    perf: opts.perf,
    onPair: sink.onPair,
    onStart: sink.onStart,
    logAll: opts.logAll,
    cacheDir: MITM_CA_DIR,
    targetHost,
    interceptHosts,
    captureExternal: !!values["capture-external"],
    retryMs: opts.retryMs,
    onStatus: (msg) => log(msg, C.dim),
  });

  // --continue/--resume: the preload above covers the likely session; when
  // there was nothing to preload, say why the view starts empty.
  if (CLIENT.name === "claude" && !opts.fresh && isContinuation(claudeArgs) && !speculateSid) {
    log("Continuing a session — prior turns merge into Session view on Claude's first request", C.dim);
  }

  // --inform-agent: tell the traced agent it runs under a tracing proxy, and
  // how to bypass it for the rare command that misbehaves behind one (the
  // wrangler case: proxy-present code paths change tool behavior). Claude
  // only — the other client CLIs have no system-prompt flag.
  let childArgs = claudeArgs;
  if (opts.informAgent) {
    if (CLIENT.name === "claude") {
      childArgs = [...claudeArgs, "--append-system-prompt", agentAwarenessNote(liveInstance?.snapshot().port, resolve(logFile))];
      log("Agent informed of the traced env (--append-system-prompt)", C.dim);
    } else {
      log(`--inform-agent supports claude only — for ${CLIENT.name}, put the note in its instructions file (see docs/agent-awareness.md)`, C.yellow);
    }
  }

  // Live mode: the .jsonl is the deliverable — `cctrace view` rebuilds the UI
  // from it anytime, so don't also write a snapshot .html at exit (on big
  // sessions it runs to hundreds of MB). Static mode's whole point is the
  // self-contained .html, so it keeps the finalize step.
  stopRun = spawnClaudeWithCapturer(
    claudePath, childArgs, capturer, opts, logFile,
    traceIdentityEnv(resolve(logFile), liveInstance?.snapshot() ?? null),
    opts.liveMode ? undefined : sink.writeHtml,
    (pid) => liveInstance?.update({ agentPid: pid }),
    sink.summary,
    // The tombstone is the cross-project run catalog: point it at the merged
    // session file, not the trace the merge just absorbed.
    (path) => liveInstance?.update({ logFile: path }),
    (stats) => liveInstance?.update({ ...stats, performance: sink.meter?.snapshot() }),
    // Static mode has no registry entry to patch; the seal job keys its
    // file by pid then.
    opts.liveMode ? instanceId : undefined,
  ).stop;
}

async function runNodeMode(claudePath: string, claudeArgs: string[], opts: RunOpts) {
  log("Mode: Node.js --require injection (legacy)", C.blue);

  const preloadPath = await buildPreload();
  const loaderPath = join(dirname(import.meta.path), "loader.cjs");

  let livePort = opts.port;
  // The child process authenticates its /api/pair POSTs with this id.
  const instanceId = crypto.randomUUID();
  // Set when node spawns: how a dashboard stop reaches the traced child.
  let stopNode: ((sig: string) => void) | null = null;
  if (opts.liveMode) {
    // Legacy mode: the preload names the log file itself, so the server can't
    // exclude it from prior-trace scans — pair-id dedupe covers that instead.
    let instance: InstanceHandle | null = null;
    const server = createServer({
      ...await bindTo(opts),
      logDir: opts.logDir,
      noHistory: opts.fresh,
      withFiles: opts.withFiles,
      stopKind: "run",
      onShutdown: ({ force }) => {
        log(`Stop requested from the dashboard — ending the traced session${force ? " (force)" : ""}`, C.yellow);
        if (stopNode) stopNode(force ? "SIGKILL" : "SIGTERM");
        else process.exit(0);
      },
      meta: pageMeta(CLIENT.name),
      dataDir: DATA_DIR,
      instanceId,
      self: () => instance?.snapshot() ?? null,
      onSession: (sid) => instance?.update({ sessionId: sid }),
      onPrompt: (p) => instance?.update({ firstPrompt: p }),
    });
    livePort = server.port;
    instance = registerInstance(DATA_DIR, {
      id: instanceId,
      pid: process.pid,
      port: livePort,
      project: pageMeta().project || "",
      projectPath: pageMeta().projectPath || "",
      logFile: "",
      mode: "node",
      client: CLIENT.name,
      startedAt: new Date().toISOString(),
    });
    process.on("exit", () => instance?.tombstone());
    log(`Live UI: http://localhost:${livePort}/trace`, C.green);
    log(`Dashboard (all runs): http://localhost:${livePort}/dashboard`, C.dim);
    if (!opts.noOpen) {
      setTimeout(() => openBrowser(`http://localhost:${livePort}/trace`), 500);
    }
  }

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    CCTRACE_TRACE_ALL: opts.logAll ? "true" : "false",
    CCTRACE_INCLUDE_ALL: "true",
    CCTRACE_OPEN_BROWSER: opts.noOpen ? "false" : "true",
    CCTRACE_SERVER_MODE: opts.liveMode ? "true" : "false",
    CCTRACE_SERVER_PORT: String(livePort),
    CCTRACE_INSTANCE_ID: instanceId,
    CCTRACE_LOG_DIR: opts.logDir,
  };
  if (opts.logName) env.CCTRACE_LOG_NAME = opts.logName;

  log(`Tracing: ${opts.logAll ? "ALL requests" : "/v1/messages"}`, C.cyan);
  console.log("");

  const spawnArgs = ["--require", loaderPath, claudePath, ...claudeArgs];
  const child: ChildProcess = spawn("node", spawnArgs, { env, stdio: "inherit", cwd: process.cwd() });
  muteTerm();

  child.on("error", (err) => {
    for (const line of unmuteTerm()) console.log(line);
    log(`Error: ${err.message}`, C.yellow);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    for (const line of unmuteTerm()) console.log(line);
    if (signal) log(`Terminated: ${signal}`, C.yellow);
    else if (code === 0) log("Session complete", C.green);
    process.exit(code ?? 0);
  });

  let shuttingDown = false;
  const handleSignal = (sig: string) => {
    if (shuttingDown && sig !== "SIGKILL") return;
    shuttingDown = true;
    child.kill(sig as NodeJS.Signals);
  };
  stopNode = handleSignal;
  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
}

/** Resolve the capture mode: honor --mode, else auto-detect from the binary. */
function resolveMode(claudePath: string): { mode: "mitm" | "base-url" | "node"; runPath: string } {
  const requested = values.mode?.toLowerCase();
  const jsPath = resolveClaudeBashWrapper(claudePath);
  const effectivePath = jsPath || claudePath;
  const native = isNativeBinary(claudePath) || (jsPath ? isNativeBinary(jsPath) : false);

  if (requested === "node") return { mode: "node", runPath: effectivePath };
  if (requested === "base-url") return { mode: "base-url", runPath: jsPath && !native ? effectivePath : claudePath };
  if (requested === "mitm") return { mode: "mitm", runPath: native ? (jsPath && isNativeBinary(jsPath) ? jsPath : claudePath) : claudePath };

  // auto
  if (native) {
    log("Detected: native binary (Bun-compiled)", C.yellow);
    return { mode: "mitm", runPath: jsPath && isNativeBinary(jsPath) ? jsPath : claudePath };
  }
  return { mode: "node", runPath: effectivePath };
}

/** The --inform-agent note, appended to Claude's system prompt: what the
 * traced env means and the one escape hatch worth knowing. Kept terse — it
 * rides every request of the session. */
function agentAwarenessNote(port: number | undefined, traceFile: string): string {
  if (requiredProxy()) return [
    "cctrace is recording this session. Keep the supplied proxy and trust settings for every request.",
    "If the upstream proxy fails, stop. Never bypass it or retry directly.",
    port ? `Live trace UI: http://localhost:${port}/trace` : "",
    `Trace file: ${traceFile}`,
  ].filter(Boolean).join("\n");
  return [
    "cctrace: this session's HTTPS traffic is traced by a local transparent proxy (HTTPS_PROXY points at it; subprocesses inherit it).",
    port ? `Live trace UI: http://localhost:${port}/trace — every request, token, and cost this session puts on the wire.` : "",
    `Trace file: ${traceFile}.`,
    "Anthropic API calls are captured; other hosts pass through an opaque tunnel (bytes counted, content untouched). The proxy adds a few milliseconds to a call, never seconds.",
    "Caveat: some tools change behavior when proxy env vars are set (wrangler swaps undici's global dispatcher, so its timeout overrides only take effect with the proxy vars unset).",
    "If a large upload or deploy times out through the proxy, re-run just that one command with the proxy cleared: env -u HTTPS_PROXY -u https_proxy <command> (if the network itself needs a proxy, set HTTPS_PROXY to that real proxy instead).",
    "Never unset the proxy globally or kill the cctrace process — that severs the whole session's capture.",
  ].filter(Boolean).join(" ");
}

async function main() {
  // Internal: the detached seal helper the exit path spawns. Not a public
  // subcommand — dispatched before anything else, does its housekeeping and
  // exits.
  if (ARGV_HEAD === "__seal") {
    await runSealJobs(RAW_ARGV.slice(1));
    process.exit(0);
  }
  if (ARGV_HEAD === "__shapes") {
    await fillShapes(DATA_DIR);
    process.exit(0);
  }
  if (ARGV_HEAD === "__seal-part") {
    await archiveTrace(resolve(RAW_ARGV[1] ?? ""));
    process.exit(0);
  }
  if (SUBCOMMAND) {
    const rest = RAW_ARGV.slice(1);
    if (SUBCOMMAND === "view") {
      if (await runView(rest)) return; // serving: the web server keeps us alive
    }
    else if (SUBCOMMAND === "clean") await runClean(rest);
    else if (SUBCOMMAND === "merge") await runMerge(rest);
    else if (SUBCOMMAND === "compress") await runCompress(rest);
    else if (SUBCOMMAND === "purge") await runPurge(rest);
    else if (SUBCOMMAND === "compact") await runCompact(rest);
    else if (SUBCOMMAND === "spec") await runSpec(rest);
    else if (SUBCOMMAND === "ps") await runPs(rest);
    else if (SUBCOMMAND === "history") await runHistory(rest);
    else if (SUBCOMMAND === "insights") await runInsights(rest);
    else if (SUBCOMMAND === "perf") await runPerf(rest);
    else if (SUBCOMMAND === "store") runStore(rest);
    else if (SUBCOMMAND === "adopt") await runAdopt(rest);
    else if (SUBCOMMAND === "title") await runTitle(rest);
    else if (SUBCOMMAND === "doctor") await runDoctor(rest);
    else if (SUBCOMMAND === "export") await runExport(rest);
    process.exit(0);
  }

  if (values.version) {
    console.log(`cctrace v${versionWithCommit()}`);
    const latest = availableUpdate(readUpdateCache(DATA_DIR));
    if (latest) console.log(`latest: v${latest} (update available)`);
    process.exit(0);
  }

  if (values.help) {
    showHelp();
    process.exit(0);
  }

  // Identity-id masking (session/user/device uuids) is OPT-IN — a local
  // session uuid is workflow identity, not a credential, and masking it
  // breaks sid-keyed continuity. Credentials always redact, no opt-out.
  if (values["redact-ids"] || process.env.CCTRACE_REDACT_IDS === "1") {
    setIdentityRedaction(true);
  }

  if (values["print-ca"]) {
    migrateLegacyCa();
    const certs = await ensureCerts(MITM_CA_DIR);
    console.log(certs.caCertPath);
    process.exit(0);
  }

  const requestedMode = values.mode?.toLowerCase();
  if (requestedMode && !CAPTURE_MODES.includes(requestedMode as (typeof CAPTURE_MODES)[number])) {
    console.error(`[cctrace] Error: unknown --mode "${requestedMode}". Use one of: ${CAPTURE_MODES.join(", ")}.`);
    process.exit(1);
  }

  const dirs = traceDirsFor(values.dir);
  const opts: RunOpts = {
    ...captureTuning(values),
    perf: perfMode(values.perf ?? process.env.CCTRACE_PERF),
    port: values.port ? parseInt(values.port, 10) : DEFAULT_PORT,
    bind: bindOptions(values),
    liveMode: !values.static,
    logDir: dirs.writeDir,
    readDirs: dirs.readDirs,
    noCompress: !!values["no-compress"],
    logName: values.log,
    logAll: !values["messages-only"],
    noOpen: !!values["no-open"],
    fresh: !!values.fresh,
    noAutoMerge: !!values["no-auto-merge"],
    withFiles: values.with ? [...values.with] : [],
    informAgent: !!values["inform-agent"],
    bypassHosts: values["bypass-host"] ? [...values["bypass-host"]] : [],
  };

  const pin = requiredProxy();
  if (pin) {
    if (opts.bypassHosts?.length || requestedMode === "node")
      throw new Error("CCTRACE_REQUIRED_PROXY leaves no way around the proxy: drop --bypass-host and --mode node, or unset it");
    // Pin ancillary requests and child traffic too. MITM replaces the
    // child's HTTPS proxy with its local CONNECT listener at spawn time.
    Object.assign(process.env, pinnedEnv(pin));
  }
  log(`cctrace v${versionWithCommit()}`, C.dim);
  if (dirs.legacy) {
    // Read for continuity, never written: one line so the user knows where
    // new traces go and how to bring the old ones along.
    log(`Legacy ${relative(process.cwd(), dirs.legacy) || dirs.legacy} still holds traces — new traces go to the store; move them: cctrace adopt`, C.yellow);
  }
  await maybeOfferUpdate();
  // Refresh the update cache in the background — never blocks the session.
  if (!NO_UPDATE_CHECK) refreshUpdateCache(DATA_DIR).catch(() => {});
  refreshPricingCache(DATA_DIR).catch(() => {});

  const clientPath = findClient();
  log(`${CLIENT.name === "claude" ? "Claude" : CLIENT.name}: ${clientPath}`, C.blue);
  if (claudeArgs.length) log(`${CLIENT.name} args: ${claudeArgs.join(" ")}`, C.blue);

  // Non-Claude clients (codex, grok, kimi) always run mitm: base-url rides
  // ANTHROPIC_BASE_URL and node mode injects into Claude's fetch — both are
  // Claude-specific plumbing. The mitm side needs neither; HTTPS_PROXY plus
  // the combined CA bundle (#17) cover Rust/Go/Node clients alike.
  if (CLIENT.name !== "claude") {
    if (requestedMode && requestedMode !== "auto" && requestedMode !== "mitm") {
      console.error(`[cctrace] Error: --mode ${requestedMode} only applies to Claude — ${CLIENT.name} is traced via mitm.`);
      process.exit(1);
    }
    await runProxyCapture("mitm", clientPath, claudeArgs, opts);
    return;
  }

  const { mode, runPath } = resolveMode(clientPath);
  if (pin && mode === "node") throw new Error("CCTRACE_REQUIRED_PROXY needs --mode mitm or --mode base-url");

  // Legacy node mode injects .cache/preload.cjs + src/loader.cjs, which only
  // exist when running from the repo — the compiled binary carries neither.
  if (mode === "node" && IS_COMPILED) {
    console.error(
      "[cctrace] node mode (legacy fetch injection) needs the cctrace sources — " +
        "run it via bun instead (bunx @thevibeworks/cctrace), or use --mode mitm/base-url.",
    );
    process.exit(1);
  }

  if (mode === "node") {
    await runNodeMode(runPath, claudeArgs, opts);
  } else {
    await runProxyCapture(mode, runPath, claudeArgs, opts);
  }
}

main().catch((err) => {
  console.error("[cctrace] Error:", err.message);
  process.exit(1);
});
