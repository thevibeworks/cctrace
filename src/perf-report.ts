import { existsSync, statSync } from "fs";
import { categorizeUrl } from "./categorize";
import { runKey, tracePairs, type TraceParseStats } from "./history";
import { listAllRuns } from "./instances";
import { extractCallInfo, extractSessionId, fmtBytes, fmtCompact, shortModel } from "./summarize";
import type { RunPerformance } from "./perf-run";
import { fmtUs, localUs, originReportedMs, streamRate } from "./perf-view";
import type { TracePair } from "./types";

// `cctrace perf`: how fast the model calls of a run were, and what tracing
// them cost. The data layer; the command itself is runPerf in cli.ts.

// Read one record at a time. Retain numbers only. Pool observations, never
// the percentiles of individual requests. Above 100k use reservoir sampling
// for quantiles; counts/means/max remain exact.
class Series {
  private values: number[] = [];
  private total = 0;
  private count = 0;
  private max = 0;
  private seed = 216;
  add(v?: number | null) {
    if (v == null || !Number.isFinite(v) || v < 0) return;
    this.count++;
    this.total += v;
    this.max = Math.max(this.max, v);
    if (this.values.length < 100_000) this.values.push(v);
    else {
      this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
      const i = Math.floor(this.seed / 4294967296 * this.count);
      if (i < this.values.length) this.values[i] = v;
    }
  }
  result() {
    const a = this.values.sort((x,y) => x-y);
    const q = (p: number) => a[Math.ceil(p * a.length) - 1]!;
    return { n: this.count, retained: a.length, mean: this.total / this.count,
      p50: q(.5), p95: q(.95), p99: q(.99), max: this.max };
  }
}

class Model {
  constructor(readonly model: string, readonly stream: boolean, readonly timed: boolean) {}
  calls = 0;
  excluded = 0;
  chunks = 0;
  sampled = 0;
  stalls = 0;
  enqueueStalls = 0;
  private metrics = new Map<string, Series>();
  add(key: string, value?: number | null) {
    if (value == null || !Number.isFinite(value) || value < 0) return;
    if (!this.metrics.has(key)) this.metrics.set(key, new Series());
    this.metrics.get(key)!.add(value);
  }
  result() {
    const { model, stream, timed, calls, excluded, chunks, sampled, stalls, enqueueStalls } = this;
    return { model, stream, timed, calls, excluded, chunks, sampled, stalls, enqueueStalls,
      metrics: Object.fromEntries([...this.metrics].map(([k, v]) => [k, v.result()])) };
  }
}

export function performanceFold(wire?: unknown) {
  const groups = new Map<string, Model>();
  let records = 0;
  return {
    add(pair: TracePair) {
      records++;
      if (categorizeUrl(pair.request.url, pair.client, wire) !== "messages") return;
      const r = pair.response, info = extractCallInfo(pair);
      const p = r?.perf?.version === 1 ? r.perf : undefined;
      const model = typeof info?.model === "string" ? info.model.replace(/[^-\w.:/]/g, "_").slice(0, 128) : "unknown";
      const stream = info?.stream || r?.firstTokenMs != null || /text\/event-stream/i.test(r?.headers?.["content-type"] ?? "");
      const key = [model, stream, !!p].join("|");
      if (!groups.has(key)) groups.set(key, new Model(model, stream, !!p));
      const g = groups.get(key)!;
      g.calls++;
      if (!r || r.status < 200 || r.status >= 300 || r.truncated || info?.error || p?.cancelled) {
        g.excluded++;
        return;
      }
      const end = p ? p.endUs / 1000 : pair.duration;
      const token = p?.firstTokenUs != null ? p.firstTokenUs / 1000 : r.firstTokenMs;
      g.add("requestBytes", pair.request.bodyBytes);
      g.add("responseBytes", r.bodyBytes);
      g.add("durationMs", end);
      g.add("firstByteMs", p?.firstByteUs != null ? p.firstByteUs / 1000 : r.firstByteMs);
      g.add("ttftMs", token);
      g.add("outputTokens", info?.output);
      const rate = streamRate(pair, info);
      g.add("tokensPerSecond", rate);
      g.add("originReportedMs", originReportedMs(r.headers));
      if (!p) return;
      g.add("inCctraceUs", localUs(p));
      g.add("attempts", p.attempts);
      g.add("bodyReadUs", p.bodyReadUs);
      g.add("decodeUs", p.decodeUs);
      g.add("dispatchUs", p.dispatchUs);
      g.add("fetchHeadersMs", (p.headersUs - p.dispatchUs) / 1000);
      if (p.firstTokenUs != null) g.add("fetchToTokenMs", (p.firstTokenUs - p.dispatchUs) / 1000);
      g.add("captureUs", p.captureUs);
      g.add("scanUs", p.scanUs);
      g.add("sinkWaitUs", p.sinkWaitUs);
      g.add("redactUs", p.redactUs);
      g.add("gapJitterMs", p.gapUs && p.gapUs.sd / 1000);
      g.add("maxGapMs", p.gapUs && p.gapUs.max / 1000);
      g.add("maxPullMs", p.pullUs && p.pullUs.max / 1000);
      g.add("totalHoldUs", p.holdNs && p.holdNs.total / 1000);
      g.add("maxHoldUs", p.holdNs && p.holdNs.max / 1000);
      if (p.holdNs && p.chunks > 0) g.add("meanHoldUs", p.holdNs.total / (1000 * p.chunks));
      if (Number.isSafeInteger(p.chunks) && p.chunks > 0) g.chunks += p.chunks;
      if (Number.isSafeInteger(p.stalls) && p.stalls > 0) g.stalls += p.stalls;
      const a = Array.isArray(p.samples) ? p.samples : [];
      for (let i = 0; i + 3 < a.length; i += 4) {
        if (!validSample(a, i)) break;
        g.sampled++;
        g.add("chunkBytes", a[i+1]);
        g.add("holdUs", a[i+2]! / 1000);
        if (i) {
          const delta = intervals(a, i);
          g.add("gapMs", delta.gap / 1000);
          g.add("pullMs", a[i+3]! / 1000);
          g.add("readWaitMs", delta.read / 1000);
          g.add("enqueueGapMs", delta.out / 1000);
          if (delta.out >= p.stallUs) g.enqueueStalls++;
        }
      }
    },
    /** Most-called model first. */
    result: () => ({ records, groups: [...groups.values()].map((g) => g.result()).sort((a, b) => b.calls - a.calls) }),
  };
}

// Reconstruct the two sides of the pump at read time. Arrival times are
// rounded to microseconds. A sub-microsecond discrepancy can round below 0.
function intervals(a: number[], i: number) {
  const gap = a[i]! - a[i-4]!;
  const prev = a[i-2]! / 1000;
  return { gap, read: Math.max(0, gap - prev - a[i+3]!), out: Math.max(0, gap - prev + a[i+2]! / 1000) };
}

function validSample(a: number[], i: number) {
  for (let j = i; j < i + 4; j++) if (!Number.isFinite(a[j]) || a[j]! < 0) return false;
  return !i || a[i]! >= a[i-4]!;
}

/** A numeric-only export, one row per retained sample. No wire ids or text. */
export function chunkCsv(pair: TracePair, ordinal: number): string {
  const p = pair.response?.perf;
  if (p?.version !== 1 || !Array.isArray(p.samples)) return "";
  const a = p.samples;
  const rows = [];
  for (let i = 0; i+3 < a.length; i += 4) {
    const index = i / 4 + 1;
    const at = a[i]!, bytes = a[i+1]!, hold = a[i+2]!, wait = a[i+3]!;
    if (!validSample(a, i)) break;
    const delta = i ? intervals(a, i) : null;
    rows.push([ordinal, index, at, bytes, hold, delta?.gap ?? "", i ? wait : "",
      delta ? Math.round(delta.read) : "", delta ? Math.round(delta.out) : "",
      Number(index === p.firstTokenChunk), Number(!!p.cancelled), Number(!!pair.response?.truncated)].join(","));
  }
  return rows.join("\n");
}

export const CHUNK_CSV_HEADER = "record,chunk,arrival_us,bytes,hold_ns,gap_us,pull_us,read_wait_us,enqueue_gap_us,first_output,cancelled,truncated";

/** The pairs of a target, one at a time and in the order they were written.
 * Each once: a merged session file repeats the pairs of its runs. */
export async function* targetPairs(files: string[], opts: { session?: string; wire?: unknown; stats?: TraceParseStats }): AsyncGenerator<TracePair> {
  const seen = new Set<string>();
  for (const file of files) for await (const pair of pairsAtRest(file, opts.stats)) {
    if (seen.has(pair.id) || (opts.session && !extractSessionId(pair, opts.wire).startsWith(opts.session))) continue;
    seen.add(pair.id);
    yield pair;
  }
}

/** A live run archives its parts while this reads the ones before them. */
async function* pairsAtRest(file: string, stats?: TraceParseStats): AsyncGenerator<TracePair> {
  try { yield* tracePairs(file, stats); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !existsSync(`${file}.zst`)) throw err;
    yield* tracePairs(`${file}.zst`, stats);
  }
}

export async function performanceReport(files: string[], dataDir: string, opts: { session?: string; wire?: unknown } = {}) {
  const fold = performanceFold(opts.wire);
  const damage: TraceParseStats = { torn: 0, invalid: 0 };
  for await (const pair of targetPairs(files, { ...opts, stats: damage })) fold.add(pair);
  const result = fold.result();
  // What tracing cost the machine is known when the run ends, so it is in the
  // run's registry entry. It counts for exactly the pairs that run recorded: a
  // session across runs, a purged trace or a copy has none to show. The entry
  // names the live .jsonl; the file has been archived since.
  const keys = new Set(files.map(runKey));
  const runs = opts.session || keys.size !== 1 ? [] : listAllRuns(dataDir, true).filter((i) =>
    i.endedAt && i.performance && i.logFile && keys.has(runKey(i.logFile)) && i.pairs === result.records);
  let diskBytes = 0;
  for (const file of files) diskBytes += (statSync(file, { throwIfNoEntry: false }) ?? statSync(`${file}.zst`, { throwIfNoEntry: false }))?.size ?? 0;
  return { ...result, diskBytes, damage, process: runs.length === 1 ? runs[0]!.performance : undefined };
}
export type PerformanceReport = Awaited<ReturnType<typeof performanceReport>>;

// The rows a person asks for. --json has every metric.
const ms = (v: number) => fmtUs(v * 1000);
const count = (v: number) => (v < 1000 ? String(Math.round(v)) : fmtCompact(v));
const ROWS: Array<[metric: string, label: string, fmt: (v: number) => string]> = [
  ["ttftMs", "first output", ms],
  ["durationMs", "whole call", ms],
  ["tokensPerSecond", "tokens per second", (v) => v.toFixed(v < 10 ? 1 : 0)],
  ["outputTokens", "output tokens", count],
  ["requestBytes", "request body", fmtBytes],
  ["responseBytes", "response body", fmtBytes],
  ["gapMs", "gap between chunks", ms],
  ["gapJitterMs", "jitter in a call", ms],
  ["inCctraceUs", "in cctrace, per call", fmtUs],
  ["holdUs", "in cctrace, per chunk", fmtUs],
];

export function renderPerformance(r: PerformanceReport): string {
  const out: string[] = [];
  const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  if (!r.groups.length) out.push("No model calls in this trace.");
  for (const g of r.groups) {
    out.push(`${shortModel(g.model)}${g.stream ? "" : ", not streamed"}: ${plural(g.calls, "call")}` +
      (g.excluded ? `, ${g.excluded} left out (failed, cut short or cancelled)` : "") +
      (g.timed ? "" : "; recorded without chunk timings"));
    const rows = ROWS.filter(([metric]) => g.metrics[metric]);
    // A rate or a first output is not known for every call; say so where it
    // is not. The chunk rows count chunks.
    const covered = (metric: string) => {
      const { n } = g.metrics[metric]!;
      return metric === "gapMs" || metric === "holdUs" || n >= g.calls - g.excluded ? "" : ` (${plural(n, "call")})`;
    };
    if (rows.length) out.push("  " + "".padEnd(30) + ["p50", "p95", "p99", "max"].map((h) => h.padStart(10)).join(""));
    for (const [metric, label, fmt] of rows) {
      const v = g.metrics[metric]!;
      out.push("  " + (label + covered(metric)).padEnd(30) + [v.p50, v.p95, v.p99, v.max].map((x) => fmt(x).padStart(10)).join(""));
    }
    if (g.chunks) out.push(`  ${plural(g.chunks, "chunk")}, ${plural(g.stalls, "gap")} of 250ms or more` +
      (g.sampled && g.sampled < g.chunks ? `; percentiles from the ${g.sampled.toLocaleString("en-US")} kept one by one` : ""));
    out.push("");
  }
  if (r.process) out.push("cctrace itself: " + processCost(r.process, r.records));
  if (r.damage.torn || r.damage.invalid) out.push(`Skipped ${plural(r.damage.torn + r.damage.invalid, "damaged line")}.`);
  return out.join("\n").trimEnd();
}

/** What the capture process used over the whole run. */
function processCost(p: RunPerformance, records: number): string {
  const cpu = p.userUs != null && p.systemUs != null ? p.userUs + p.systemUs : null;
  return [
    cpu != null ? `${fmtUs(cpu)} CPU (${(100 * cpu / Math.max(1, p.wallUs)).toFixed(1)}% of one core)` : "",
    p.peakRssKiB != null ? `${fmtBytes(p.peakRssKiB * 1024)} peak memory` : "",
    `${fmtBytes(p.jsonlBytes)} written`,
    `${fmtUs((p.encodeUs + p.writeUs) / Math.max(1, records))} to log a request`,
  ].filter(Boolean).join(", ");
}
