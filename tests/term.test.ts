import { describe, expect, test } from "bun:test";
import { parseCliArgs } from "../src/args";
import { COMMANDS, mainHelp, meant, topicHelp } from "../src/help";
import { cellsOf, drawShape, fit, paint, printTable, screen } from "../src/term";

const plain = paint(screen({ isTTY: false }));

describe("help", () => {
  test("the first screen fits a terminal and leads to everything", () => {
    const text = mainHelp(plain);
    expect(text.split("\n").length).toBeLessThanOrEqual(36);
    for (const line of text.split("\n")) expect(line.length).toBeLessThan(80);
    expect(text).toContain("cctrace help options");
  });
  test("every command has its text, folded to the width", () => {
    for (const name of Object.keys(COMMANDS)) {
      const text = topicHelp(name, plain, 72);
      expect(text).toContain("cctrace " + name);
      expect(text.length).toBeGreaterThan(120);
      for (const line of text.split("\n").slice(2)) expect(line.length).toBeLessThanOrEqual(72);
    }
    expect(topicHelp("options", plain)).toContain("--no-open");
    expect(topicHelp("nosuch", plain)).toBe("");
  });
  test("a mistyped command is met with the one that was meant", () => {
    expect(meant("veiw")).toBe("view");
    expect(meant("histroy")).toBe("history");
    expect(meant("docter")).toBe("doctor");
    for (const word of ["fix", "explain", "banana"]) expect(meant(word)).toBe("");
    expect(() => parseCliArgs(["veiw"])).toThrow('did you mean "view"');
    expect(() => parseCliArgs(["banana"])).toThrow('unexpected argument "banana"');
  });
});

describe("the list", () => {
  const col = (head: string, ...cells: string[]) => ({ head, cells });
  const table = (width: number) => printTable({ width, color: false, cells: true }, {
    before: [col("ACTIVE", "now", "2h ago")],
    shapes: ["u13579".repeat(6), ""],
    title: col("TITLE", "修复登录页面 and then some more words ".repeat(4), "Short"),
    after: [col("PROJECT", "orchard", "a-rather-long-name"), col("AGENT", "claude", "codex"), col("COST", "$1.20", ""), col("ID", "e8d27b37", "a5b01677")],
    optional: ["shape", "AGENT", "COST", "PROJECT"],
  });
  test("no line is longer than the screen, and the title is always there", () => {
    for (const width of [40, 60, 80, 100, 140, 200]) {
      const lines = table(width).split("\n");
      expect(lines.length).toBe(3);
      for (const line of lines) expect(cellsOf(line)).toBeLessThanOrEqual(width);
      expect(lines[1]).toContain("修复");
      expect(lines[2]).toContain("a5b01677");
    }
    expect(table(200)).toContain("codex");
    expect(table(60)).not.toContain("codex");
  });
  test("a cut never splits a wide character", () => {
    expect(fit("修复登录页面", 9)).toBe("修复登...");
    expect(cellsOf(fit("修复登录页面", 8))).toBeLessThanOrEqual(8);
  });
  test("a prompt is a full cell, and a pipe gets no drawing and no color", () => {
    expect(drawShape("u19", 14, { width: 80, color: false, cells: true }).text).toBe("█▁█");
    expect(drawShape("u19", 14, screen({ isTTY: false })).text).toBe("");
    expect(plain.you("x")).toBe("x");
    expect(paint(screen({ isTTY: true, columns: 80 }, { NO_COLOR: "1" })).strong("x")).toBe("x");
  });
});
