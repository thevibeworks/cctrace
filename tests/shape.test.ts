import { describe, expect, test } from "bun:test";
import { foldShape, scriptWeight, shapeSvg, shellWeight, toolWeight, type Weight } from "../src/shape";

describe("shape", () => {
  // The same cases as ccx's TestShellWeight: one scale, two programs.
  test("a shell command weighs what it does", () => {
    const cases: [string, Weight][] = [
      ["ls -la && git status | head", 2],
      ["grep -rn 'a > b' src 2>/dev/null | wc -l", 2],
      ["git -C repo log --oneline -3; cat x.go", 2],
      ["FOO=1 BAR='a b' cat x", 2],
      ["go test ./... 2>&1 | tail -5", 3],
      ["cd web && npm run build", 3],
      ["python3 - <<'E'\nopen('x','w').write('rm y > z')\nE", 3],
      ["node x.js > /tmp/out.txt", 3],
      ["cat > app/x.ts <<'EOF'\nls\nEOF", 4],
      ["echo hi >> notes.md", 4],
      ["sed -i 's/a/b/' x.go", 4],
      ["ls && rm -rf dist", 4],
      ["git add -A && git commit -m x", 4],
      ["/usr/bin/git push", 4],
      ["", 2],
    ];
    for (const [cmd, want] of cases) expect([cmd, shellWeight(cmd)]).toEqual([cmd, want]);
  });

  // The same cases as ccx's TestScriptWeight.
  test("a Codex script weighs the heaviest call in it", () => {
    const cases: [string, Weight][] = [
      ["await tools.apply_patch(`*** Begin Patch`)", 4],
      ["const r = await tools.exec_command({cmd: \"ls -la\\nrg foo src\"}); text(r)", 2],
      ["await Promise.all([tools.exec_command({cmd:'cat a'}), tools.exec_command({cmd:`make test`, workdir:'x'})])", 3],
      ["await tools.exec_command({\"cmd\":\"sed -i \\\"s/a/b/\\\" x.go\"})", 4],
      ["for (const f of files) await tools.exec_command({cmd: \"cat \" + f})", 2],
      ["await tools.exec_command({cmd: build})", 3],
      ["await tools.exec_command({cmd:\"ls\"}); await tools.exec_command(opts)", 3],
      ["await tools.write_stdin({session_id: 3})", 2],
      ["text(\"hi\")", 3],
    ];
    for (const [src, want] of cases) expect([src, scriptWeight(src)]).toEqual([src, want]);
    expect(toolWeight("exec", { input: cases[0]![0] })).toBe(4);
  });

  test("a tool weighs what it does", () => {
    expect([toolWeight("Edit"), toolWeight("Read"), toolWeight("Task"), toolWeight("Bash", { command: "ls" })]).toEqual([4, 2, 3, 2]);
    expect(toolWeight("shell", { command: ["bash", "-lc", "sed -i s/a/b/ x"] })).toBe(4);
    expect(toolWeight("exec_command", { cmd: "make" })).toBe(3);
    expect(toolWeight("Bash", null)).toBe(3);
  });

  test("a short run keeps one cell per act, and nothing recorded draws nothing", () => {
    expect(foldShape(["u", 1, 2, "u", 3, 4])).toBe("u03u69");
    expect(foldShape([])).toBe("");
    expect(foldShape(["u"])).toBe("");
  });

  test("a long run folds to 40 cells and keeps its prompts", () => {
    for (const asks of [1, 2, 7, 13, 14, 40, 500]) for (const per of [1, 3, 60, 900]) {
      const acts: ("u" | Weight)[] = [];
      for (let a = 0; a < asks; a++) { acts.push("u"); for (let i = 0; i < per; i++) acts.push((1 + (i % 4)) as Weight); }
      const s = foldShape(acts);
      expect([asks, per, s.length > 0 && s.length <= 40, s[0]]).toEqual([asks, per, true, "u"]);
      if (asks <= 13) expect([asks, per, s.split("u").length - 1]).toEqual([asks, per, asks]);
    }
    const s = foldShape(["u", ...Array(200).fill(2), ...Array(200).fill(4)] as ("u" | Weight)[]);
    expect(s).toMatch(/^u3333.*9999$/);
  });

  test("the strip is digits in, geometry out", () => {
    expect(shapeSvg("u0<script>9")).not.toContain("script");
    expect(shapeSvg("")).toContain('class="none"');
  });
});
