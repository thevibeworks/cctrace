import type { StreamTap } from "./stream";

// Tokens per second while the reply is still arriving.
//
// The wire bills output tokens once, at the end. Until then there are the
// characters that arrived and, on Claude, `estimated_tokens`: the provider's
// own running estimate of thinking it does not show, sent as increments. The
// constants below are fitted on recorded replies, and each finished reply
// corrects the next one of its model. Measured on 51k recorded Claude calls
// (docs/performance.md): half of the replies over 400 tokens land within 8% of
// the bill, nine in ten within 24%. So the page writes "≈".
//
// A model that hides its reasoning and sends no estimate (OpenAI, xAI) has no
// honest number while it thinks. `blind` says so, and the page prints words.
//
// The proxy's pump does none of this. It already keeps the chunks for the
// trace; a page that is being looked at has them read twice a second, and
// with no page open nothing runs.

export interface LiveReading {
  /** Estimated output tokens so far, thinking included where it is known. */
  tokens: number;
  /** ms from the request to the first delta of any kind; null = none yet. */
  ttftMs: number | null;
  /** ms from that first delta to the newest bytes: the rate's clock, the same
   * one streamRate uses for the finished reply. */
  spanMs: number;
  /** ms since the newest bytes. A span, not a time: the page's clock may not
   * be the server's. */
  quietMs: number;
  phase: "waiting" | "thinking" | "writing" | "tool";
  /** The tool whose input is being written. */
  tool?: string;
  /** Part of this reply was thinking the wire neither shows nor measures: the
   * count misses it while the clock ran, so there is no rate to print. */
  blind?: true;
}

/** Characters per token, of prose and of tool input. */
interface Divisors { text: number; json: number }
const CLAUDE: Divisors = { text: 2.7, json: 1.9 };
const OTHER: Divisors = { text: 3.9, json: 3.0 };
/** A tool call is billed for its name, id and braces too: characters of JSON
 * the stream never shows. */
const CALL_CHARS = 40;
/** The thinking estimate moves in steps of 50 and is short by what the last
 * step did not reach, 55 to 100 tokens a block whatever its length. */
const THINKING_REST = 50;
/** CJK and full-width characters are close to a token each everywhere. */
const WIDE = /[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/g;

/** What a model's finished replies taught about the estimate. */
export class Calibration {
  private scale = new Map<string, number>();
  of(model: string): number { return this.scale.get(model) ?? 1; }
  /** estimate: ours of the visible output, before scaling. billed: the same
   * part of the bill. A short reply says little and is not learned from. */
  learn(model: string, estimate: number, billed: number) {
    if (!(estimate > 5) || !(billed > 60)) return;
    const seen = Math.min(2, Math.max(1 / 2, billed / estimate));
    this.scale.set(model, this.of(model) * 0.9 + seen * 0.1);
  }
}

export class LiveReader {
  private decoder = new TextDecoder();
  private read = 0;
  private carry = "";
  private text = 0;
  private json = 0;
  private wide = 0;
  private thought = 0;
  /** A thinking block that has shown neither words nor an estimate yet. */
  private unmeasured = false;
  /** This block's estimate has begun. */
  private counted = false;
  private blind = false;
  private phase: LiveReading["phase"] = "waiting";
  private tool = "";
  private readonly div: Divisors;

  constructor(private readonly tap: StreamTap, readonly model: string, private readonly startMs: number) {
    this.div = /claude/i.test(model) ? CLAUDE : OTHER;
  }

  /** The estimate of visible output alone, before calibration. */
  get visible(): number { return this.text / this.div.text + this.json / this.div.json + this.wide * 0.9; }

  /** Read what arrived since last time. */
  advance() {
    const { chunks } = this.tap;
    let text = "";
    for (; this.read < chunks.length; this.read++) text += this.decoder.decode(chunks[this.read]!, { stream: true });
    if (!text) return;
    const lines = (this.carry + text).split("\n");
    this.carry = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      let e: any;
      try { e = JSON.parse(line.slice(5)); } catch { continue; }
      this.event(e);
    }
  }

  private event(e: any) {
    if (!e || typeof e !== "object") return;
    if (e.type === "content_block_start") {
      const b = e.content_block || {};
      if (b.type === "thinking" || b.type === "redacted_thinking") { this.phase = "thinking"; this.unmeasured = true; this.counted = false; }
      else if (b.type === "tool_use" || b.type === "server_tool_use") { this.phase = "tool"; this.tool = String(b.name || ""); this.json += CALL_CHARS; }
      else this.phase = "writing";
    } else if (e.type === "content_block_stop") {
      this.settle();
    } else if (e.type === "content_block_delta") {
      const d = e.delta || {};
      if (typeof d.text === "string") this.count(d.text, "text");
      else if (typeof d.partial_json === "string") this.count(d.partial_json, "json");
      // Shown thinking is text; hidden thinking is the provider's estimate.
      // Both on one delta are the same tokens told twice.
      else if (typeof d.estimated_tokens === "number") {
        this.thought += d.estimated_tokens + (this.counted ? 0 : THINKING_REST);
        this.counted = true;
        this.unmeasured = false;
      }
      // An explicit null is "nothing worth counting yet", from a stream that counts.
      else if ("estimated_tokens" in d) this.unmeasured = false;
      else if (d.thinking) { this.count(d.thinking, "text"); this.unmeasured = false; }
    } else if (typeof e.type === "string" && e.type.startsWith("response.")) {
      const item = e.item || {};
      if (e.type === "response.output_item.added") {
        this.settle();
        if (item.type === "reasoning") { this.phase = "thinking"; this.blind = true; }
        else if (/call$/.test(item.type || "")) { this.phase = "tool"; this.tool = String(item.name || ""); }
        else this.phase = "writing";
      } else if (typeof e.delta === "string" && !/reasoning/.test(e.type)) this.count(e.delta, /text/.test(e.type) ? "text" : "json");
    } else if (e.object === "chat.completion.chunk" && Array.isArray(e.choices)) {
      for (const c of e.choices) {
        const d = c?.delta || {};
        if (d.reasoning_content) { this.phase = "thinking"; this.count(d.reasoning_content, "text"); }
        if (d.content) { this.phase = "writing"; this.count(d.content, "text"); }
        for (const t of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
          this.phase = "tool";
          if (t?.function?.name) this.tool = String(t.function.name);
          if (t?.function?.arguments) this.count(t.function.arguments, "json");
        }
      }
    }
  }

  private settle() {
    if (this.unmeasured) this.blind = true;
    this.unmeasured = false;
  }

  private count(s: string, kind: "text" | "json") {
    const wide = s.match(WIDE)?.length ?? 0;
    this.wide += wide;
    this[kind] += s.length - wide;
  }

  reading(cal: Calibration, now = Date.now()): LiveReading {
    const { firstTokenAt, lastAt } = this.tap;
    return {
      tokens: Math.round(this.visible * cal.of(this.model) + this.thought),
      ttftMs: firstTokenAt == null ? null : firstTokenAt - this.startMs,
      spanMs: firstTokenAt == null || lastAt == null ? 0 : Math.max(0, lastAt - firstTokenAt),
      quietMs: Math.max(0, now - (lastAt ?? this.startMs)),
      phase: firstTokenAt == null ? "waiting" : this.phase,
      ...(this.phase === "tool" && this.tool ? { tool: this.tool } : {}),
      ...(this.blind || this.unmeasured ? { blind: true as const } : {}),
    };
  }
}
