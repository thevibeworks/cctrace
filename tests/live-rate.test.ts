import { describe, expect, test } from "bun:test";
import { Calibration, LiveReader } from "../src/live-rate";
import { captureTee, type StreamTap } from "../src/stream";

const enc = new TextEncoder();
const sse = (...events: unknown[]) => events.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("");
const block = (type: string, extra = {}) => ({ type: "content_block_start", content_block: { type, ...extra } });
const delta = (d: unknown) => ({ type: "content_block_delta", delta: d });
const stop = { type: "content_block_stop" };
const read = (model: string, text: string, tap: Partial<StreamTap> = {}) => {
  const r = new LiveReader({ chunks: [enc.encode(text)], firstTokenAt: 1900, lastAt: 6900, ...tap }, model, 0);
  r.advance();
  return r;
};

describe("reading a reply while it streams", () => {
  test("text, tool input and the provider's thinking estimate add up, on streamRate's own clock", () => {
    const r = read("claude-opus-5-6", sse(block("thinking"), delta({ type: "thinking_delta", thinking: "", estimated_tokens: 50 }), delta({ type: "thinking_delta", thinking: "", estimated_tokens: 100 }), stop,
      block("text"), delta({ type: "text_delta", text: "x".repeat(270) }), stop));
    const at = r.reading(new Calibration(), 7000);
    expect(at).toEqual({ tokens: 300, ttftMs: 1900, spanMs: 5000, quietMs: 100, phase: "writing" }); // 150 + 50 the steps miss + 270 / 2.7
  });
  test("a chunk may end anywhere, inside a character too", () => {
    const bytes = enc.encode(sse(block("text"), delta({ type: "text_delta", text: "héllo 世界 ".repeat(20) })));
    const chunks: Uint8Array[] = [];
    const r = new LiveReader({ chunks, firstTokenAt: 1, lastAt: 2 }, "claude-opus-5-6", 0);
    for (let i = 0; i < bytes.length; i += 7) { chunks.push(bytes.slice(i, i + 7)); r.advance(); }
    const whole = read("claude-opus-5-6", new TextDecoder().decode(bytes));
    expect(r.visible).toBe(whole.visible);
    expect(r.visible).toBeGreaterThan(36); // forty wide characters are most of it
  });
  test("it says what the model is doing, and which tool it is calling", () => {
    expect(read("claude-opus-5-6", "", { firstTokenAt: undefined, lastAt: undefined }).reading(new Calibration(), 800)).toMatchObject({ phase: "waiting", ttftMs: null, tokens: 0, quietMs: 800 });
    expect(read("claude-opus-5-6", sse(block("tool_use", { name: "Edit" }), delta({ type: "input_json_delta", partial_json: "{}" }))).reading(new Calibration())).toMatchObject({ phase: "tool", tool: "Edit" });
  });
  test("thinking nobody measured makes the reply blind, to its end", () => {
    const hidden = sse({ type: "response.output_item.added", item: { type: "reasoning" } }, { type: "response.output_item.added", item: { type: "message" } }, { type: "response.output_text.delta", delta: "done" });
    expect(read("gpt-6-astra", hidden).reading(new Calibration())).toMatchObject({ phase: "writing", blind: true });
    expect(read("claude-opus-5-6", sse(block("thinking"), delta({ type: "signature_delta", signature: "x" }), stop, block("text"))).reading(new Calibration()).blind).toBe(true);
    // a stream that counts and found nothing worth counting is not blind
    expect(read("claude-opus-5-6", sse(block("thinking"), delta({ type: "thinking_delta", thinking: "", estimated_tokens: null }), stop, block("text"))).reading(new Calibration()).blind).toBeUndefined();
    // chat completions show their reasoning, so it is counted
    expect(read("kimi-k3", sse({ object: "chat.completion.chunk", choices: [{ delta: { reasoning_content: "x".repeat(390) } }] })).reading(new Calibration())).toMatchObject({ phase: "thinking", tokens: 100 });
  });
  test("finished replies correct the next one of their model, within bounds, short ones not at all", () => {
    const cal = new Calibration();
    for (let i = 0; i < 60; i++) cal.learn("m", 100, 120);
    expect(cal.of("m")).toBeCloseTo(1.2, 2);
    expect(cal.of("other")).toBe(1);
    cal.learn("other", 100, 50);
    expect(cal.of("other")).toBe(1);
    for (let i = 0; i < 99; i++) cal.learn("wild", 10, 9999);
    expect(cal.of("wild")).toBeLessThanOrEqual(2);
  });
  test("the pump hands out its own chunk list and clocks, and the client still gets every byte", async () => {
    let tap: StreamTap | undefined;
    const text = sse(block("text"), delta({ type: "text_delta", text: "hello" }));
    const { stream, captured } = captureTee(new Response(text).body!, { onTap: (t) => { tap = t; } });
    expect(await new Response(stream).text()).toBe(text);
    await captured;
    expect(tap!.firstTokenAt).toBeGreaterThan(0);
    expect(tap!.lastAt).toBeGreaterThanOrEqual(tap!.firstTokenAt!);
    const r = new LiveReader(tap!, "claude-opus-5-6", 0);
    r.advance();
    expect(r.visible).toBeCloseTo(5 / 2.7);
  });
});
