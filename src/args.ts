import { CLIENTS } from "./clients";
import { meant } from "./help";
import { parseArgs } from "util";
import type { PerfMode } from "./performance";

// CLI argument handling, split from cli.ts so it stays a pure, testable unit.
//
// Contract (docker/kubectl style):
//   cctrace [OPTIONS] [-- CLAUDE_ARGS...]
// Everything after the FIRST "--" is passed to the Claude CLI verbatim (any
// later "--" included). cctrace's own options are parsed strictly: an unknown
// flag or stray positional is an error with a hint, never silently swallowed.

export const CLI_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  "no-update-check": { type: "boolean" },
  static: { type: "boolean", short: "s" },
  mode: { type: "string" }, // auto | mitm | base-url | node
  "messages-only": { type: "boolean" },
  perf: { type: "string" },
  "live-bodies": { type: "string" }, // folded | full (disk capture stays full)
  "live-body-mb": { type: "string" }, // retained request-body budget
  "upstream-retry": { type: "string" }, // retry window in seconds, 0 disables
  "capture-external": { type: "boolean" },
  "intercept-host": { type: "string", multiple: true },
  "bypass-host": { type: "string", multiple: true },
  "redact-ids": { type: "boolean" },
  "no-open": { type: "boolean" },
  "print-ca": { type: "boolean" },
  log: { type: "string" },
  dir: { type: "string" },
  port: { type: "string", short: "p" },
  host: { type: "string" },
  "allow-host": { type: "string", multiple: true },
  "claude-path": { type: "string" },
  "client-path": { type: "string" }, // generic form for codex/grok profiles

  "inform-agent": { type: "boolean" },

  "data-dir": { type: "string" },
  "cache-dir": { type: "string" }, // legacy alias for --data-dir (pre-0.6)
  fresh: { type: "boolean" },
  "no-auto-merge": { type: "boolean" },
  "no-compress": { type: "boolean" },
  with: { type: "string", multiple: true },
} as const;

/** A user-facing usage error: print the message and exit, no stack trace. */
export class CliUsageError extends Error {}

export function perfMode(value: string = "chunks"): PerfMode {
  if (value === "chunks" || value === "summary" || value === "off") return value;
  throw new CliUsageError("--perf must be chunks, summary or off");
}

export function captureTuning(values: { "live-bodies"?: string; "live-body-mb"?: string; "upstream-retry"?: string }): {
  liveBodies: "full" | "folded"; liveBodyBytes: number; retryMs: number;
} {
  const liveBodies = values["live-bodies"] ?? "folded";
  if (liveBodies !== "folded" && liveBodies !== "full") throw new CliUsageError("--live-bodies must be folded or full");
  const numeric = (key: "live-body-mb" | "upstream-retry", fallback: number, max: number) => {
    const raw = values[key];
    const n = raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < (key === "live-body-mb" ? 1 : 0) || n > max) {
      throw new CliUsageError(`--${key} must be an integer from ${key === "live-body-mb" ? 1 : 0} to ${max}`);
    }
    return n;
  };
  return { liveBodies, liveBodyBytes: numeric("live-body-mb", 64, 4096) * 1024 * 1024,
    retryMs: numeric("upstream-retry", 30, 60) * 1000 };
}

/** Split argv at the first "--": cctrace's own args before, Claude's after. */
export function splitArgv(argv: string[]): { own: string[]; claudeArgs: string[] } {
  const i = argv.indexOf("--");
  return i === -1
    ? { own: argv, claudeArgs: [] }
    : { own: argv.slice(0, i), claudeArgs: argv.slice(i + 1) };
}

export function parseCliArgs(argv: string[]) {
  const { own, claudeArgs } = splitArgv(argv);
  try {
    const { values } = parseArgs({
      args: own,
      options: CLI_OPTIONS,
      allowPositionals: false,
      strict: true,
    });
    return { values, claudeArgs };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const token = /'([^']+)'/.exec(e.message || "")?.[1];
    if (e.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" && token) {
      throw new CliUsageError(
        `unknown option "${token}"\n` +
          `  cctrace options:  cctrace --help\n` +
          `  to pass it to Claude, put it after "--":  cctrace -- ${token}`,
      );
    }
    if (e.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" && token) {
      if (token in CLIENTS) {
        throw new CliUsageError(`the client goes first:  cctrace ${token} ${own.filter((a) => a !== token).join(" ")}`.trimEnd());
      }
      const near = meant(token);
      throw new CliUsageError(
        (near ? `no command "${token}", did you mean "${near}"?\n` : `unexpected argument "${token}"\n`) +
          `  to pass it to Claude, put it after "--":  cctrace -- ${token}`,
      );
    }
    // e.g. missing value for a string option
    throw new CliUsageError(`${e.message || String(err)}\n  see: cctrace --help`);
  }
}
