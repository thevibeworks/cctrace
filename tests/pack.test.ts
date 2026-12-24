import { describe, expect, test } from "bun:test";
import { bodySize, createPacker, createUnpacker, lineSize, rewriteLines } from "../src/pack";
import type { TracePair } from "../src/types";

// The trace format's promise (issue #123): a line stores what is new, and
// reading it back gives the pair that was written, byte for byte.

const image = (seed: number) => "data:image/png;base64," + Buffer.from(new Uint8Array(30_000).map((_, i) => (i * 31 + seed * 17 + (i >> 5) * seed) & 255)).toString("base64");
const screenshot = (n: number) => ({ type: "message", role: "user", content: [{ type: "input_text", text: `shot ${n}` }, { type: "input_image", image_url: image(n) }] });
const call = (n: number) => ({ type: "function_call", name: "shell", call_id: `c${n}`, arguments: `{"cmd":"step ${n}"}` });

const codex = (n: number, input: unknown[], extra: object = {}): TracePair => ({
  id: `p${n}`,
  request: {
    timestamp: n, method: "POST", url: "https://chatgpt.com/backend-api/codex/responses",
    headers: { "session-id": "11111111-0000-4000-8000-000000000001" },
    body: { model: "gpt-6", instructions: "You are Codex. ".repeat(600), input, stream: true, ...extra },
  },
  response: { timestamp: n + 1, status: 200, headers: {}, bodyRaw: `event: response.completed ${n}` },
  duration: 1, loggedAt: "2026-12-24T00:00:00.000Z", client: "codex",
});

/** A run whose every request re-sends the whole history plus two new items. */
const run = (turns: number) => {
  const history: unknown[] = [];
  return Array.from({ length: turns }, (_, n) => {
    history.push(screenshot(n), call(n));
    return codex(n, [...history]);
  });
};

const packAll = (pairs: TracePair[], packer = createPacker()) => pairs.map((p) => packer.pack(p).text);
const readAll = (lines: string[]) => { const u = createUnpacker(); return lines.map((l) => u.read(l)); };

describe("packing", () => {
  test("a re-sent history reads back byte for byte, and costs a few bytes to store", () => {
    const pairs = run(30);
    const wire = pairs.map((p) => JSON.stringify(p));
    const lines = packAll(pairs);
    expect(readAll(lines).map((p) => JSON.stringify(p))).toEqual(wire);
    // The last request alone is 30 turns of history; its line holds one turn.
    expect(wire[29]!.length).toBeGreaterThan(29 * 40_000);
    expect(lines[29]!.length).toBeLessThan(45_000);
    expect(lines[29]).toContain('"instructions":0,"input":[[0,60]]');
  });

  test("growth follows new content: a turn that adds nothing adds a line of constant size", () => {
    const history = run(20).at(-1)!.request.body as { input: unknown[] };
    const packer = createPacker();
    const first = packer.pack(codex(0, history.input)).text.length;
    const again = [1, 2, 3].map((n) => packer.pack(codex(n, structuredClone(history.input))).text.length);
    expect(first).toBeGreaterThan(800_000);
    expect(Math.max(...again)).toBeLessThan(600);
  });

  test("a line with nothing worth packing is written exactly as before", () => {
    const small = codex(1, [call(1)], { instructions: "short" });
    expect(createPacker().pack(small).text).toBe(JSON.stringify(small));
    const noBody = { ...small, request: { ...small.request, body: null } } as TracePair;
    expect(createPacker().pack(noBody).text).toBe(JSON.stringify(noBody));
    const raw = { ...small, request: { ...small.request, body: "x".repeat(9000) } } as TracePair;
    expect(createPacker().pack(raw).text).toBe(JSON.stringify(raw));
  });

  test("the pair handed in is not touched", () => {
    const p = codex(1, [screenshot(1)]);
    const before = JSON.stringify(p);
    createPacker().pack(p);
    expect(JSON.stringify(p)).toBe(before);
  });

  test("wire values that look like the packed form survive", () => {
    const odd = codex(1, [{ packed: { w: 1, items: [0, 1] } }, screenshot(1), { type: "hole", image_url: null }], { tools: [[0, 42], [42, 2]], note: '{"packed":{"w":1,"items":[0,1],"blobs":[0,0],"line":5,' });
    const [line] = packAll([odd]);
    expect(JSON.stringify(readAll([line!])[0])).toBe(JSON.stringify(odd));
  });

  // Claude marks the last message cacheable, so every turn the marker moves
  // and the message around the screenshot changes. The screenshot does not.
  test("a screenshot is stored once, whatever moves around it", () => {
    const shot = (n: number, marked: boolean) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: [{ type: "image", source: { type: "base64", data: image(n) } }, { type: "text", text: "taken" }], ...(marked ? { cache_control: { type: "ephemeral" } } : {}) }] });
    const pairs = Array.from({ length: 8 }, (_, t) => codex(t, Array.from({ length: t + 1 }, (_, n) => shot(n, n === t))));
    const lines = packAll(pairs);
    expect(readAll(lines)).toEqual(pairs);
    const all = lines.join("\n");
    for (let n = 0; n < 8; n++) expect(all.split(image(n)).length - 1).toBe(1);
    // ...also for a reader that comes to it past skipped lines
    const u = createUnpacker();
    for (const l of lines.slice(0, 7)) u.skip(l);
    expect(u.read(lines[7]!)).toEqual(pairs[7]!);
  });

  test("text that has no UTF-8 form is not confused with its neighbours", () => {
    const pad = "a".repeat(5000);
    // Two halves of different emoji, and the replacement character both decode to.
    const cut = ["\ud83d", "\ud83e", "\ufffd"].map((c, i) => codex(i, [{ type: "message", text: pad + c }]));
    expect(readAll(packAll(cut)).map((p) => JSON.stringify(p))).toEqual(cut.map((p) => JSON.stringify(p)));
  });

  test("sizes are those of the full pair, without serializing it again", () => {
    const pairs = [...run(3), codex(9, [{ type: "message", text: "汉字 é 🙂 ".repeat(900) }])];
    const lines = packAll(pairs);
    const back = readAll(lines);
    pairs.forEach((p, i) => {
      expect(lineSize(lines[i]!)).toBe(JSON.stringify(p).length);
      expect(bodySize(back[i]!.request.body)).toBe(JSON.stringify(p.request.body).length);
    });
    expect(lineSize('{"id":"plain"}')).toBe(14);
  });

  test("items are where the packer says they are: a live trace reads them by offset", () => {
    const packer = createPacker();
    for (const p of [codex(1, [{ type: "message", text: "汉字".repeat(3000) }, call(1)]), codex(2, [call(1), screenshot(2)])]) {
      const packed = packer.pack(p);
      const bytes = Buffer.from(packed.text);
      const { newItems, newBlobs } = JSON.parse(packed.text).packed;
      const at = (s: { start: number; bytes: number }) => JSON.parse(bytes.subarray(s.start, s.start + s.bytes).toString());
      expect(packed.items.map(at)).toEqual(newItems);
      expect(packed.blobs.map(at)).toEqual(newBlobs);
    }
  });
});

describe("windows and damage", () => {
  test("a full window starts over, so a reader never holds more than one", () => {
    const pairs = run(40);
    const lines = packAll(pairs, createPacker(100_000));
    const windows = new Set(lines.map((l) => JSON.parse(l).packed.w));
    expect(windows.size).toBeGreaterThan(2);
    expect(readAll(lines)).toEqual(pairs);
  });

  test("lines that were skipped still answer for the items they hold", () => {
    const pairs = run(10);
    const lines = packAll(pairs);
    const u = createUnpacker();
    for (const l of lines.slice(0, 9)) u.skip(l);
    expect(u.read(lines[9]!)).toEqual(pairs[9]!);
  });

  test("losing a line breaks only the lines that need it, and never yields a wrong pair", () => {
    const pairs = [codex(1, [screenshot(1)]), codex(2, [screenshot(2)]), codex(3, [screenshot(1), screenshot(3)]), codex(4, [screenshot(2)])];
    const lines = packAll(pairs);
    const u = createUnpacker();
    expect(u.read(lines[0]!)).toEqual(pairs[0]!);
    // line 2 is torn: nobody reads it
    expect(u.read(lines[2]!)).toEqual(pairs[2]!);
    expect(() => u.read(lines[3]!)).toThrow("not in this trace");
  });

  test("a window whose first line was lost is not read against the window before it", () => {
    const packer = createPacker();
    const a = packer.pack(codex(1, [screenshot(1), screenshot(2)])).text;
    packer.reset();
    packer.pack(codex(2, [screenshot(3), screenshot(4)])); // this line never reached the file
    const c = packer.pack(codex(3, [screenshot(3)])).text;
    const u = createUnpacker();
    u.read(a);
    expect(() => u.read(c)).toThrow("not in this trace");
  });
});

describe("rewriteLines", () => {
  test("dropping a pair keeps the items later pairs share with it", () => {
    const pairs = run(6);
    const out = rewriteLines(packAll(pairs), (p) => (p.id === "p0" || p.id === "p3" ? null : p));
    expect(readAll(out)).toEqual(pairs.filter((p) => p.id !== "p0" && p.id !== "p3"));
    expect(out.join("").length).toBeLessThan(JSON.stringify(pairs[5]).length * 1.2);
  });

  test("a dropped pair's own content is gone from the file", () => {
    const pairs = [codex(1, [{ type: "message", text: "SECRET".repeat(1000) }]), codex(2, [screenshot(2)])];
    expect(rewriteLines(packAll(pairs), (p) => (p.id === "p1" ? null : p)).join("\n")).not.toContain("SECRET");
  });

  test("torn and small lines stay byte-identical", () => {
    const spaced = '{"id":"s", "request":{"url":"https://x.test/"}}';
    const torn = '{"id":"t","request":{"ur';
    expect(rewriteLines([spaced, torn, "null", "7"], (p) => p)).toEqual([spaced, torn, "null", "7"]);
  });
});
