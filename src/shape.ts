// The shape of a run: how much each act of the agent touched the world, from
// words only to nothing but edits. It is the height of the tape on the trace
// page and the strip beside every run on the runs page. ccx draws the same
// scale from the transcript (internal/parser/shape.go): change both or
// neither. Pure, and shipped to the page by toString(): every table lives
// inside the function that reads it.

/** 1 said, 2 looked, 3 ran, 4 changed. */
export type Weight = 1 | 2 | 3 | 4;

/**
 * A shell command by the heaviest thing in it: it looked if every part only
 * reads, changed if a part writes files, ran otherwise. It reads words, not
 * shell grammar, and it says "ran" when in doubt.
 */
export function shellWeight(command: string): Weight {
  let cmd = command.slice(0, 4096);
  // The body of a heredoc is data; only the line that opens it is a command.
  const doc = cmd.indexOf("<<");
  const nl = doc >= 0 ? cmd.indexOf("\n", doc) : -1;
  if (nl >= 0) cmd = cmd.slice(0, nl);
  cmd = cmd.replace(/'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g, "Q");
  // A redirect into a file; a stream copy (2>&1) and /dev/null are not.
  for (const m of cmd.matchAll(/(?:^|[^0-9&<>=-])>>?\s*([^\s&|;<>()]+)/g)) {
    if (!/^\/(dev|tmp)\//.test(m[1]!)) return 4;
  }
  let weight: Weight = 2;
  for (const raw of cmd.split(/&&|\|\||[;|\n]/)) {
    const words = raw.replace(/^[ \t({!]+/, "").replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, "").split(/\s+/).filter(Boolean);
    while (words.length > 1 && /^(sudo|time|do|then)$/.test(words[0]!)) words.shift();
    if (!words.length || words[0]![0] === "#") continue;
    const name = words[0]!.replace(/^.*\//, "");
    if (/^(tee|mv|cp|rm|mkdir|touch|ln|chmod|chown|patch|apply_patch|install|rsync|truncate|dd|unzip)$/.test(name)) return 4;
    if (/^(sed|perl)$/.test(name) && (words[1] || "").startsWith("-i")) return 4;
    if (name === "git") {
      let i = 1;
      while (i < words.length && words[i]![0] === "-") i += words[i] === "-C" || words[i] === "-c" ? 2 : 1;
      if (!/^(status|log|diff|show|branch|blame|ls-files|ls-tree|rev-parse|remote|grep|fetch|describe|config|cat-file|shortlog|reflog)$/.test(words[i] || "")) return 4;
    } else if (!/^(ls|cat|head|tail|grep|rg|egrep|fgrep|zgrep|sed|awk|find|fd|wc|file|stat|du|df|tree|pwd|echo|printf|cd|sort|uniq|cut|tr|diff|cmp|jq|which|type|command|date|env|test|\[|true|sleep|export|set|less|xxd|od|strings|nl|column|ps|ss|lsof|basename|dirname|realpath|readlink|sha256sum|md5sum|man)$/.test(name)) {
      weight = 3;
    }
  }
  return weight;
}

/**
 * A Codex script (its one tool, exec, takes a JavaScript program) by the
 * heaviest call written in it. A command the script computes counts as run.
 */
export function scriptWeight(src: string): Weight {
  if (/\bapply_patch\s*\(/.test(src)) return 4;
  let weight = 2;
  let read = 0;
  for (const m of src.matchAll(/\bexec_command\(\s*\{[^{}"'`]*?"?cmd"?\s*:\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)/g)) {
    read++;
    weight = Math.max(weight, shellWeight(m[1]!.slice(1, -1).replace(/\\n/g, "\n").replace(/\\([\s\S])/g, "$1")));
  }
  const calls = (src.match(/\btools\s*[.[]/g) || []).length;
  if (!calls || (src.match(/\bexec_command\b/g) || []).length > read) weight = Math.max(weight, 3);
  return weight as Weight;
}

/** A call by its tool, a shell call by its command, a script by its calls. */
export function toolWeight(name: string, input?: any): Weight {
  if (/^(Edit|Write|MultiEdit|NotebookEdit|ApplyPatch|apply_patch|Create|StrReplaceFile|WriteFile|edit|write|patch)$/.test(name)) return 4;
  if (/^(Read|NotebookRead|view_image|ReadFile|Grep|Glob|LS|LSP|ToolSearch|WebSearch|WebFetch|TodoWrite|UpdatePlan|update_plan|TaskUpdate|TaskList|AskUserQuestion|ExitPlanMode|EnterPlanMode|read|grep|glob|list|webfetch|websearch|web_search|todowrite)$/.test(name)) return 2;
  const cmd = input && (input.command ?? input.cmd);
  if (typeof cmd === "string") return shellWeight(cmd);
  // codex's `shell` takes an argv: ["bash", "-lc", "..."].
  if (Array.isArray(cmd) && cmd.length) return shellWeight(String(cmd[cmd.length - 1]));
  if (name === "exec" && input && typeof input.input === "string") return scriptWeight(input.input);
  return 3;
}

/**
 * Acts folded into at most 40 cells: 'u' is a prompt from the human, '0' to
 * '9' the mean weight of the work in that cell. Every prompt keeps a cell of
 * its own while they fit in a third of the strip.
 */
export function foldShape(acts: ("u" | Weight)[]): string {
  const CELLS = 40;
  const THIRD = Math.floor(CELLS / 3);
  const asks = acts.filter((a) => a === "u").length;
  const work = acts.length - asks;
  if (!work) return "";
  let every = 1;
  let room = work;
  if (acts.length > CELLS) {
    every = Math.max(1, Math.ceil(asks / THIRD));
    // A prompt can cut a shared cell in two, so each costs two.
    room = CELLS - 2 * Math.ceil(asks / every);
  }
  let out = "";
  let sum = 0;
  let n = 0;
  let cell = -1;
  let ask = 0;
  let act = 0;
  const flush = () => {
    if (n) out += Math.floor((6 * (sum - n) + n) / (2 * n));
    sum = n = 0;
  };
  for (const a of acts) {
    if (a === "u") {
      if (ask++ % every === 0) { flush(); out += "u"; }
      continue;
    }
    const at = Math.floor((act++ * room) / work);
    if (at !== cell) { flush(); cell = at; }
    sum += a;
    n++;
  }
  flush();
  return out;
}

/** The strip as an svg; a run whose shape was not measured is a hollow cell. */
export function shapeSvg(shape: string): string {
  if (!shape) return '<svg class="shape" viewBox="0 0 120 18" aria-hidden="true"><path class="none" d="M.5 7.5h7v10h-7z"/></svg>';
  let work = "";
  let asks = "";
  for (let i = 0; i < shape.length; i++) {
    const c = shape.charCodeAt(i) - 48;
    if (shape[i] === "u") asks += "M" + i * 3 + " 0h2v18h-2z";
    else if (c >= 0 && c <= 9) {
      const h = 3 + Math.floor((c * 15) / 9);
      work += "M" + i * 3 + " " + (18 - h) + "h2v" + h + "h-2z";
    }
  }
  return '<svg class="shape" viewBox="0 0 120 18" aria-hidden="true"><path class="w" d="' + work + '"/><path class="u" d="' + asks + '"/></svg>';
}
