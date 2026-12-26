// The terminal in the house's language (docs/design/house.md): orange is
// the human, the rest is ink. ccx prints the same list (internal/cmd).

export interface Screen { width: number; color: boolean; cells: boolean }

/** Nobody folds the lines of a pipe: a file, a filter, an agent. */
const PIPED = 160;

export function screen(out: { isTTY?: boolean; columns?: number } = process.stdout, env = process.env): Screen {
  if (!out.isTTY) return { width: PIPED, color: false, cells: false };
  const dumb = env.TERM === "dumb";
  const lang = (env.LC_ALL || env.LC_CTYPE || env.LANG || "utf-8").toLowerCase();
  return { width: Math.max(40, out.columns || 80), color: !dumb && !env.NO_COLOR, cells: !dumb && /utf-?8/.test(lang) };
}

export function paint(s: Screen, env = process.env) {
  const on = (code: string) => (text: string) => (s.color && text ? `\x1b[${code}m${text}\x1b[0m` : text);
  const you = on(/^(truecolor|24bit)$/.test(env.COLORTERM || "") ? "38;2;239;133;46" : "38;5;208");
  const strong = on("1");
  return { strong, quiet: on("2"), you, mark: () => strong("cctrace") + (s.cells ? you("▮") : "") };
}

/** Cells a text takes: a CJK character or an emoji takes two. */
export function cellsOf(text: string): number {
  return Bun.stringWidth(text);
}
export function fit(text: string, width: number): string {
  if (cellsOf(text) <= width) return text;
  let out = "", used = 0;
  for (const c of text) {
    const w = cellsOf(c);
    if (used + w > width - 3) break;
    out += c; used += w;
  }
  return out.trimEnd() + "...";
}

/** A run's strip in n characters: a full orange cell where the human spoke,
 * height for the weight of the work. */
export function drawShape(shape: string, n: number, s: Screen): { text: string; width: number } {
  if (!s.cells || !shape) return { text: "", width: 0 };
  const p = paint(s), heights = "▁▂▃▄▅▆▇█", per = Math.max(1, Math.ceil(shape.length / n));
  let text = "", width = 0;
  for (let i = 0; i < shape.length; i += per, width++) {
    const part = shape.slice(i, i + per);
    if (part.includes("u")) { text += p.you("█"); continue; }
    let sum = 0;
    for (const c of part) sum += Number(c);
    text += heights[Math.min(7, Math.floor((sum * 7) / (9 * part.length)))];
  }
  return { text, width };
}

export interface Column { head: string; cells: string[]; right?: boolean; quiet?: boolean }
const SHAPE = 14;
const TITLE_MIN = 34;
const TITLE_MAX = 72;

/**
 * Prints rows with the title as the column that gives and takes. `optional`
 * names the columns that go when the line is too short, first one first;
 * "shape" is the strip.
 */
export function printTable(s: Screen, o: { before: Column[]; shapes?: string[]; title: Column; after: Column[]; optional: string[]; faint?: boolean[] }): string {
  const p = paint(s), gone = new Set<string>();
  const wide = (c: Column) => Math.max(cellsOf(c.head), ...c.cells.map(cellsOf));
  const shown = (list: Column[]) => list.filter((c) => !gone.has(c.head) && (c.head === "" || c.cells.some((x) => x)));
  const strip = () => s.cells && !gone.has("shape") && !!o.shapes?.some((x) => x);
  const titles = o.title.cells.map((x) => fit(x, TITLE_MAX));
  const want = Math.max(cellsOf(o.title.head), ...titles.map(cellsOf));
  const room = () => s.width - 1 - [...shown(o.before), ...shown(o.after)].reduce((n, c) => n + wide(c) + 2, 0) - (strip() ? SHAPE + 2 : 0);
  for (const name of o.optional) { if (room() >= Math.min(want, TITLE_MIN)) break; gone.add(name); }
  const width = Math.max(12, Math.min(room(), want));
  const cell = (c: Column, text: string, w: number, head: boolean, last: boolean) => {
    const pad = " ".repeat(Math.max(0, w - cellsOf(text)));
    const inked = head || c.quiet ? p.quiet(text) : text;
    return c.right ? pad + inked : last ? inked : inked + pad;
  };
  const line = (row: number) => {
    const head = row < 0, get = (c: Column) => (head ? c.head : c.cells[row] || "");
    const after = shown(o.after);
    const parts = shown(o.before).map((c) => cell(c, get(c), wide(c), head, false));
    if (strip()) { const d = head ? { text: "", width: 0 } : drawShape(o.shapes![row] || "", SHAPE, s); parts.push(d.text + " ".repeat(SHAPE - d.width)); }
    const t = fit(head ? o.title.head : titles[row]!, width);
    parts.push((head ? p.quiet(t) : o.faint?.[row] ? p.quiet(t) : p.strong(t)) + (after.length ? " ".repeat(Math.max(0, width - cellsOf(t))) : ""));
    after.forEach((c, i) => parts.push(cell(c, get(c), wide(c), head, i === after.length - 1)));
    return parts.join("  ").trimEnd();
  };
  return [line(-1), ...titles.map((_, i) => line(i))].join("\n");
}

