import type { TracePair } from "./types";
import type { StreamPerformance } from "./performance";

// Pure helpers behind every stream timing a reader sees. The page gets them
// by toString() (PAGE_FUNCTIONS in ui.ts), so they may call each other and
// nothing else. The styles are in src/web/page.css.

/** Microseconds at the precision a person reads: 13.9µs, 1.23ms, 851ms, 1.91s, 12m 04s. */
export function fmtUs(us: unknown): string {
  if (typeof us !== "number" || !Number.isFinite(us) || us < 0) return "\u2014";
  if (us < 1000) return Number(us.toFixed(us < 100 ? 1 : 0)) + "\u00b5s";
  if (us < 10_000) return (us / 1000).toFixed(2) + "ms";
  if (us < 999_500) return Math.round(us / 1000) + "ms";
  if (us < 120_000_000) return (us / 1_000_000).toFixed(2) + "s";
  const s = Math.round(us / 1_000_000);
  return Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s";
}

/**
 * Output tokens per second between first output and the end of the stream.
 * Thinking the provider keeps to itself (empty deltas) is billed as output but
 * was over before the first output arrived, so it is not in the count. Null
 * when a summary of it was shown: the clock starts at the summary, the thinking
 * goes on behind it, and nothing says when it ended. Null
 * when the reply took under 250ms to arrive: 479 tokens in 3ms, after 5s of
 * silence, is a buffer being emptied and not a speed.
 */
export function streamRate(pair: TracePair, info: { output: number; thinking?: number; error?: unknown }): number | null {
  const r = pair.response, p = r?.perf;
  if (!r || r.status < 200 || r.status >= 300 || r.truncated || p?.cancelled || info?.error || !(info?.output > 0)) return null;
  const first = p?.firstTokenUs != null ? p.firstTokenUs / 1000 : r.firstTokenMs;
  const end = p ? p.endUs / 1000 : pair.duration;
  if (first == null || end - first < 250) return null;
  if (info.thinking && /"response\.reasoning_summary_text\.delta"/.test(r.bodyRaw ?? "")) return null;
  const thinkingShown = /"(?:thinking|reasoning_content)":\s*"(?!")|"response\.reasoning_text\.delta"/.test(r.bodyRaw ?? "");
  const tokens = info.output - (thinkingShown ? 0 : info.thinking ?? 0);
  return tokens > 0 ? tokens * 1000 / (end - first) : null;
}

/** What the provider says it spent (Server-Timing), when it says so. */
export function originReportedMs(headers?: Record<string, string>): number | undefined {
  const value = headers?.["server-timing"];
  if (typeof value !== "string") return;
  const match = /(?:^|,)\s*x-originResponse\s*;\s*dur\s*=\s*(\d+(?:\.\d+)?)\s*(?=,|;|$)/i.exec(value);
  if (match && Number.isFinite(Number(match[1]))) return Number(match[1]);
}

/** Time a call spent in cctrace's own hands before its bytes went on: getting
 * the request out, then every chunk's time in the pump. Socket buffers on
 * either side are not in it. */
export function localUs(p: StreamPerformance): number {
  return p.dispatchUs + (p.holdNs ? p.holdNs.total / 1000 : 0);
}

export function chunkLabel(samples: number[], index: number): string {
  const k = index * 4;
  const at = samples[k] ?? 0;
  return "chunk " + (index + 1) + " at " + fmtUs(at) + " \u00b7 " + samples[k + 1] + " B" +
    (index ? " \u00b7 gap " + fmtUs(at - samples[k - 4]!) + " \u00b7 client asked after " + fmtUs(samples[k + 3]!) : "") +
    " \u00b7 in cctrace " + fmtUs(samples[k + 2]! / 1000);
}

export function timingSection(p: StreamPerformance, reported?: number): string {
  if (!p || p.version !== 1 || !Number.isFinite(p.endUs)) return "";
  // A saved trace is untrusted: only finite numbers enter the markup.
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const n = num(p.chunks), stalls = num(p.stalls), attempts = num(p.attempts);
  const sent = num(p.dispatchUs), headers = num(p.headersUs), end = num(p.endUs);
  const isOutput = p.firstTokenUs != null;
  const first = num(p.firstTokenUs ?? p.firstByteUs ?? p.headersUs);
  const phases = [
    ["var(--text-faint)", "before fetch", sent, "Reading the client's request and decoding the trace's copy of it"],
    ["var(--lane-waiting)", "to headers", headers - sent, "Fetch to response headers: network, proxy and provider" +
      (attempts > 1 ? ", across " + attempts + " attempts" : "") +
      (reported == null ? "" : ". The provider reports " + num(reported) + "ms of its own (Server-Timing)")],
    ["color-mix(in srgb, var(--lane-waiting) 50%, var(--bg))", isOutput ? "to first output" : "to first byte", first - headers, isOutput ? "Headers to the first text, shown thinking or tool input. Thinking the provider does not show happens in here" : "Headers to the first body byte"],
    ["var(--lane-model)", isOutput ? "streaming" : "body", end - first, "From there to the end of the stream"],
  ] as const;
  let html = '<div class="section perf"><h3>Timing</h3><div class="perf-bar">' +
    phases.map(([color, , us]) => '<i style="flex-grow:' + num(us) + ";background:" + color + '"></i>').join("") + '</div><div class="perf-line">' +
    phases.map(([color, label, us, tip]) => '<span title="' + label + "\n" + tip + '"><i style="background:' + color + '"></i>' + label + " <b>" + fmtUs(num(us)) + "</b></span>").join("") +
    '<span>total <b>' + fmtUs(end) + "</b></span>" +
    '<span title="in cctrace\nBefore fetch, plus the time every chunk spent between arriving and being handed on. Socket buffers and the client\'s own reading are outside this clock.">in cctrace <b>' +
    fmtUs(num(localUs(p))) + "</b></span></div>";
  if (!n) return html + "</div>";

  const gaps = p.gapUs, pull = p.pullUs, hold = p.holdNs;
  html += '<details class="fold box"><summary><span class="fold-title">' + n + (n === 1 ? " chunk" : " chunks") + '</span><span class="fold-hint">' +
    [p.cancelled ? "client hung up, " + num(p.drained) + " more read for the trace" : "",
      stalls ? '<span class="warn">' + stalls + (stalls === 1 ? " gap" : " gaps") + " of " + fmtUs(num(p.stallUs)) + " or more</span>" : "",
      gaps ? "longest gap " + fmtUs(num(gaps.max)) : ""].filter(Boolean).join(" \u00b7 ") + '</span></summary><div class="fold-body">';

  const samples = Array.isArray(p.samples) ? p.samples.slice(0, 4096 * 4).map(num) : [];
  const count = Math.floor(samples.length / 4);
  if (count > 1) {
    // Each column shows its maximum, so a one-chunk spike survives the
    // downsampling. Both rows share one chunk axis; each has its own scale.
    const columns = Math.min(160, count);
    const gap = new Array<number>(columns).fill(0), held = new Array<number>(columns).fill(0);
    let pick = 1;
    for (let i = 0; i < count; i++) {
      const j = Math.floor(i * columns / count), k = 4 * i;
      const g = i ? num(samples[k]! - samples[k - 4]!) : 0;
      gap[j] = Math.max(gap[j]!, g);
      held[j] = Math.max(held[j]!, samples[k + 2]!);
      if (g > samples[4 * pick]! - samples[4 * pick - 4]!) pick = i;
    }
    const track = (label: string, values: number[], stall: number) => {
      const top = Math.max(1, ...values);
      return '<div class="perf-track"><span>' + label + "</span><div>" + values.map((v) =>
        '<i' + (v >= stall ? ' class="stall"' : "") + ' style="height:' + (v ? Math.max(3, 100 * v / top).toFixed(1) : "0") + '%"></i>').join("") +
        "</div><span>" + fmtUs(label === "gap" ? top : top / 1000) + "</span></div>";
    };
    html += '<div class="perf-plot" style="--at:' + (pick + 0.5) * 100 / count + '%" data-samples="' + samples.join(",") + '">' +
      track("gap", gap, num(p.stallUs) || Infinity) + track("in cctrace", held, Infinity) +
      '<input type="range" aria-label="Inspect chunk" min="0" max="' + (count - 1) + '" value="' + pick +
      '" oninput="inspectChunk(this)"><output class="mono">' + chunkLabel(samples, pick) + "</output></div>";
  }
  if (hold) {
    const row = (label: string, tip: string, d: typeof hold | undefined, per: number) => !d ? "" :
      '<tr><th title="' + label + "\n" + tip + '">' + label + "</th>" +
      [d.p50, d.p95, d.p99, d.max].map((v) => "<td>" + (v == null ? "\u2014" : fmtUs(num(v) / per)) + "</td>").join("") + "</tr>";
    html += '<table class="perf-table mono"><thead><tr><th></th><th>p50</th><th>p95</th><th>p99</th><th>max</th></tr></thead><tbody>' +
      row("gap", "Between two chunks arriving", gaps, 1) +
      row("client asked after", "From handing a chunk on until the client side wanted the next", pull, 1) +
      row("in cctrace", "From a chunk arriving until it was handed on", hold, 1000) + "</tbody></table>";
  }
  html += '<div class="perf-line">' + ([
    ["read request", p.bodyReadUs], ["decode it", p.decodeUs], ["find first output", p.scanUs],
    ["then, after the last byte: assemble", p.captureUs], ["wait", p.sinkWaitUs], ["redact", p.redactUs],
  ] as const).filter(([, us]) => us != null).map(([label, us]) => "<span>" + label + " <b>" + fmtUs(num(us)) + "</b></span>").join("") + "</div>";
  if (count && n > count) html += '<div class="block-note">The first ' + count + " chunks are kept one by one. Maxima and gap counts cover all " + n + "; percentiles would not, so there are none.</div>";
  return html + "</div></details></div>";
}
