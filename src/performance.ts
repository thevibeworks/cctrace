// Monotonic, process-local clocks. No wall-clock subtraction, I/O, logging,
// or object allocation per sample. The steady-state clocks delimit
// pull -> reader.read() resolved -> controller.enqueue() returned.
export type PerfMode = "chunks" | "summary" | "off";
export const SAMPLE_LIMIT = 4096;
export const STALL_US = 250_000;

export interface Distribution {
  total: number;
  max: number;
  p50?: number;
  p95?: number;
  p99?: number;
  /** Population standard deviation in the same units as the observations. */
  sd: number;
}

export interface StreamPerformance {
  version: 1;
  /** Durations. Reading the request can include waiting on the client. */
  bodyReadUs: number;
  decodeUs: number;
  /** Offsets from HTTP handler entry. The fetch includes any retries. */
  dispatchUs: number;
  attempts: number;
  headersUs: number;
  firstByteUs?: number;
  firstTokenUs?: number;
  firstTokenChunk?: number;
  firstTokenEnqueueUs?: number;
  /** SSE prefix scanning runs after enqueue, before another pull. */
  scanUs: number;
  endUs: number;
  /** Local work after EOF, excluding the sink. */
  captureUs: number;
  /** Scheduling delay before redaction, never folded into pump residence. */
  sinkWaitUs?: number;
  redactUs?: number;
  chunks: number;
  /** Upstream reads after a disconnect never count as forwarded chunks. */
  drained: number;
  cancelled?: true;
  stallUs: number;
  stalls: number;
  gapUs?: Distribution;
  /** Time from previous enqueue return until the next pull, including scheduling. */
  pullUs?: Distribution;
  /** Time in the JS pump. Excludes buffers on both sides of that pump. */
  holdNs?: Distribution;
  /** Flat tuples [arrival offset us, bytes, hold ns, preceding pull gap us]. */
  samples?: number[];
}

class Moments {
  total = 0;
  max = 0;
  private squares = 0;
  add(x: number) {
    this.total += x;
    this.max = Math.max(this.max, x);
    this.squares += x * x;
  }

  // Sort a bounded scratch array at EOF. Never present a prefix quantile
  // as the tail of a longer stream. Moments and stall counts cover it all.
  finish(n: number, values: Float64Array): Distribution {
    const result: Distribution = {
      total: this.total, max: this.max,
      sd: Math.round(Math.sqrt(Math.max(0, this.squares / n - (this.total / n) ** 2))),
    };
    if (values.length === n) {
      values.sort();
      result.p50 = values[Math.ceil(n * .50) - 1]!;
      result.p95 = values[Math.ceil(n * .95) - 1]!;
      result.p99 = values[Math.ceil(n * .99) - 1]!;
    }
    return result;
  }
}

export class StreamMeter {
  bodyReadUs = 0;
  decodeUs = 0;
  dispatchUs = 0;
  attempts = 0;
  headersUs = 0;
  firstByteUs?: number;
  firstTokenUs?: number;
  firstTokenChunk?: number;
  firstTokenEnqueueUs?: number;
  drained = 0;
  cancelled = false;
  private chunks = 0;
  private stalls = 0;
  private endUs = 0;
  private scanNs = 0;
  private lastArrival = 0;
  private lastSent = 0;
  private samples: number[] = [];
  private gap = new Moments();
  private pull = new Moments();
  private hold = new Moments();

  constructor(private readonly start: number, private readonly mode: Exclude<PerfMode, "off">) {}

  us(at = Bun.nanoseconds()) { return Math.round((at - this.start) / 1000); }

  sent(pull: number, arrival: number, sent: number, bytes: number) {
    const at = this.us(arrival);
    const hold = sent - arrival;
    const wait = this.chunks ? Math.max(0, this.us(pull) - this.lastSent) : 0;
    if (this.chunks) {
      const gap = at - this.lastArrival;
      this.gap.add(gap);
      this.pull.add(wait);
      if (gap >= STALL_US) this.stalls++;
    } else this.firstByteUs = at;
    this.hold.add(hold);
    if (this.chunks++ < SAMPLE_LIMIT) this.samples.push(at, bytes, hold, wait);
    this.lastArrival = at;
    this.lastSent = this.us(sent);
  }

  scanned(start: number, found: boolean) {
    this.scanNs += Bun.nanoseconds() - start;
    if (found) this.token();
  }

  token() {
    this.firstTokenChunk = this.chunks;
    this.firstTokenUs = this.lastArrival;
    this.firstTokenEnqueueUs = this.lastSent;
  }

  end() { this.endUs = this.us(); }

  finish(): StreamPerformance {
    const n = this.chunks;
    const a = this.samples;
    const v = new Float64Array(n <= SAMPLE_LIMIT ? n : 0);
    const result: StreamPerformance = {
      version: 1, bodyReadUs: this.bodyReadUs, decodeUs: this.decodeUs,
      dispatchUs: this.dispatchUs, attempts: this.attempts, headersUs: this.headersUs,
      firstByteUs: this.firstByteUs, firstTokenUs: this.firstTokenUs,
      firstTokenChunk: this.firstTokenChunk, firstTokenEnqueueUs: this.firstTokenEnqueueUs,
      endUs: this.endUs, scanUs: Math.round(this.scanNs / 1000), captureUs: 0, chunks: n, drained: this.drained,
      cancelled: this.cancelled || undefined, stallUs: STALL_US, stalls: this.stalls,
    };
    if (n) {
      for (let i = 0; i < v.length; i++) v[i] = a[4 * i + 2]!;
      result.holdNs = this.hold.finish(n, v);
      if (this.mode === "chunks") result.samples = a;
    }
    if (n > 1) {
      const gaps = v.subarray(1);
      for (let i = 0; i < gaps.length; i++) gaps[i] = a[4 * i + 4]! - a[4 * i]!;
      result.gapUs = this.gap.finish(n - 1, gaps);
      for (let i = 0; i < gaps.length; i++) gaps[i] = a[4 * i + 7]!;
      result.pullUs = this.pull.finish(n - 1, gaps);
    }
    result.captureUs = this.us() - this.endUs;
    return result;
  }
}

// A response can arrive with an event line split at any byte, multiple
// events per read, pings, role-only preambles, or empty thinking deltas.
// Only inspect the prefix, after enqueue. Never infer tokens from byte count.
export function isOutputEvent(event: any): boolean {
  const content = (s: unknown) => typeof s === "string" && s.length > 0;
  if (event?.type === "content_block_delta") {
    const d = event.delta;
    return content(d?.text) || content(d?.thinking) || content(d?.partial_json);
  }
  if (typeof event?.type === "string" && /^response\.[a-z_.]+\.delta$/.test(event.type))
    return content(event.delta);
  if (event?.object === "chat.completion.chunk" && Array.isArray(event.choices))
    return event.choices.some((c: any) => content(c?.delta?.content) || content(c?.delta?.reasoning_content)
      || (Array.isArray(c?.delta?.tool_calls) && c.delta.tool_calls.some((t: any) => content(t?.function?.arguments))));
  return false;
}

/** An event over the scanner's limit is not parsed. Its kind is among its first
 * fields, and a delta that large is not an empty one. */
const isHugeOutput = (head: string): boolean => !head.includes('"signature_delta"') &&
  /^\s*\{(?:\s*"\w+"\s*:\s*(?:"[^"]{0,99}"|[\d.]+)\s*,)*\s*"(?:type|object)"\s*:\s*"(?:content_block_delta|response\.[a-z_.]+\.delta|chat\.completion\.chunk)"/.test(head);

export function outputScanner() {
  const decoder = new TextDecoder();
  let carry = "";
  let data = "";
  let head = ""; // of an event too large to keep
  let skip = false, afterCR = false;
  const limit = 64 * 1024;
  return (chunk: Uint8Array) => {
    const text = decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      // An SSE line can end in CR, LF or CRLF (even split over two reads).
      if (afterCR) {
        afterCR = false;
        if (code === 10) { start = i + 1; continue; }
      }
      if (code !== 10 && code !== 13) continue;
      afterCR = code === 13;
      const line = carry + text.slice(start, i);
      carry = "";
      start = i + 1;
      if (!line) {
        if (skip) { if (isHugeOutput(head)) return true; }
        else if (data) {
          try { if (isOutputEvent(JSON.parse(data))) return true; } catch { /* malformed SSE */ }
        }
        data = "";
        skip = false;
      } else if (!skip && line.startsWith("data:")) {
        if (data.length + line.length > limit) { skip = true; head = (data || line.slice(5)).slice(0, 512); }
        else data += (data ? "\n" : "") + line.slice(5);
      }
    }
    if (carry.length + text.length - start > limit) {
      if (!skip) head = (data || (carry + text.slice(start, start + 600)).replace(/^data:/, "")).slice(0, 512);
      skip = true;
      carry = " ";
    }
    else carry += text.slice(start);
    return false;
  };
}
