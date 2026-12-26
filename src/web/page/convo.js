// ---- The conversation ----
// One grammar for a turn. The human's ask is the only block with a ground:
// it is the turn's heading. The agent's words sit on the page. The work
// between words is one line per step that says what it did and then only the
// numbers that are not zero. The final answer is never folded. Every step
// carries its address in the left margin, and the address opens the request
// behind it.

// Calls that spawn a thread. A Workflow spawns without a prompt: its
// subagents attach by the call's open window (session.ts), several to one.
const SPAWN_TOOLS = { Task: 1, Agent: 1, TaskCreate: 1, Workflow: 1 };

// tool_use id -> subagent thread key / one-line outcome, rebuilt on each
// session render, so what a spawned thread came to is visible on its line.
let agentThreadIndex = {};
let agentThreadStats = {};
let agentThreadMeta = {};

// Spawn shape only: a task-tracking TaskCreate {subject} is a plain tool.
function isSpawnCall(name, inp) {
  return !!SPAWN_TOOLS[name] && !!(inp.subagent_type || typeof inp.prompt === 'string');
}
// The calls that keep a line of their own: spawns, skills, MCP, memory.
function isNotable(b) {
  const name = b.name || '', inp = b.input || {};
  return isSpawnCall(name, inp) || name === 'Skill' || name === 'Workflow' || name.lastIndexOf('mcp__', 0) === 0 || !!memoryOp(name, inp);
}

function toolBody(b, results) {
  const rich = b.name === 'ExitPlanMode' && b.input && typeof b.input.plan === 'string'
    ? '<div class="mdplan msg-md">' + renderMd(b.input.plan) + '</div>'
    : richToolBody(b.name, b.input);
  let body = rich ? rich + '<details class="rawin"><summary>raw input</summary>' + preBlock(formatJson(b.input)) + '</details>' : preBlock(formatJson(b.input));
  const res = results[b.id];
  if (!res) return body + '<div class="block-note">no result captured</div>';
  let rbody = '';
  if (typeof res.content === 'string') rbody = textOrHarness(res.content, false, false);
  else if (Array.isArray(res.content)) rbody = renderBlockRun(res.content, (c) => renderBlock(c));
  else rbody = preBlock(formatJson(res.content));
  return body + '<div class="tool-res' + (res.is_error ? ' errline' : '') + '">' +
    '<div class="tool-res-label">' + (res.is_error ? 'error' : 'result') + '</div>' + rbody + '</div>';
}

function renderBlockS(b, results, md, meta) {
  if (!b || (b.type !== 'tool_use' && b.type !== 'server_tool_use')) return renderBlock(b, md);
  const name = b.name || '?', inp = b.input || {};
  let title = name;
  let pv = toolPreview(name, b.input, wsRoot()) || snippet(b.input, 110);
  let cls = 'fold-tool', extra = '', icon = '';
  const mem = memoryOp(name, inp);
  if (mem) {
    // Writing to its own persistent notes is the agent remembering, not a
    // file edit like any other.
    title = memoryLabel(mem);
    pv = wsPath(inp.file_path || inp.path, wsRoot());
    cls = 'fold-mem';
    icon = ICON_MEMORY;
  } else if (isSpawnCall(name, inp)) {
    title = 'Subagent';
    cls = 'fold-agent';
    icon = UI_ICONS.gitBranch;
    const dest = b.id && agentThreadIndex[b.id];
    const stat = b.id && agentThreadStats[b.id];
    if (stat) extra += '<span class="fold-stat">' + escapeHtml(stat) + '</span>';
    if (dest) extra += '<a class="fold-link" href="' + threadHash(dest) + '" onclick="event.stopPropagation()" title="Read this subagent\u2019s own thread">open thread</a>';
  } else if (name === 'Skill') {
    title = 'Skill ' + (inp.skill || inp.command || '');
    pv = typeof inp.args === 'string' && inp.args ? inp.args : '';
    cls = 'fold-skill';
    icon = ICON_SKILL;
  } else if (name.lastIndexOf('mcp__', 0) === 0) {
    title = name.slice(5).split('__').join(' \u00b7 ');
    cls = 'fold-mcp';
    icon = ICON_MCP;
  }
  const res = results[b.id];
  if (res && res.is_error) cls += ' errline';
  return fold(title, pv, toolBody(b, results), cls, false, extra + (meta || (res && res.is_error ? '<span class="w-meta"><span class="err">error</span></span>' : '')), icon);
}

// "Read 4 files, ran 2 commands": several calls in one step, as a sentence.
const WORK_VERBS = {
  Read: ['read', 'file'], NotebookRead: ['read', 'file'], LS: ['listed', 'folder'],
  Edit: ['edited', 'file'], MultiEdit: ['edited', 'file'], NotebookEdit: ['edited', 'file'], apply_patch: ['applied', 'patch', 'patches'], Write: ['wrote', 'file'],
  Bash: ['ran', 'command'], shell: ['ran', 'command'], exec_command: ['ran', 'command'], local_shell: ['ran', 'command'],
  Grep: ['searched', 'time'], Glob: ['searched', 'time'], WebSearch: ['searched the web', 'time'], WebFetch: ['fetched', 'page'],
};
function workSentence(list) {
  const groups = [];
  for (const b of list) {
    const v = WORK_VERBS[b.name] || ['called ' + (b.name || '?'), 'time'];
    let g = groups.find(x => x.verb === v[0]);
    if (!g) groups.push(g = { verb: v[0], noun: v[1], many: v[2] || v[1] + 's', seen: {}, n: 0 });
    // Three edits of one file are one edited file.
    const target = v[1] === 'file' ? String((b.input || {}).file_path || (b.input || {}).path || (b.input || {}).notebook_path || b.id) : String(g.n);
    if (!g.seen[target]) { g.seen[target] = 1; g.n++; }
  }
  const s = groups.map(g => g.noun === 'time' ? g.verb + (g.n === 1 ? '' : ' ' + g.n + ' times') : g.verb + ' ' + g.n + ' ' + (g.n === 1 ? g.noun : g.many)).join(', ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function workFold(list, results, meta) {
  if (list.length === 1) return renderBlockS(list[0], results, false, meta);
  const objects = [];
  for (const b of list) {
    const i = b.input || {};
    const o = b.name === 'Bash' && i.description ? i.description : toolPreview(b.name || '?', i, wsRoot());
    if (o && objects.indexOf(o) === -1) objects.push(o);
  }
  return fold(workSentence(list), objects.join(', ').slice(0, 400), list.map(b => renderBlockS(b, results)).join(''), 'fold-work', false, meta);
}

// The right edge of a step's line: errors, cost, time. The hover is the
// request's own account.
function stepMeta(turn, results) {
  let errs = 0;
  for (const b of turn.blocks || []) if (b && b.type === 'tool_use' && b.id && results[b.id] && results[b.id].is_error) errs++;
  const p = turn.pairId ? pairOf(turn.pairId) : null;
  const err = errs ? '<span class="err">' + errs + ' error' + (errs === 1 ? '' : 's') + '</span>' : '';
  if (!p) {
    return '<span class="w-meta" title="No captured request matches this reply: the history was repacked, or the reply was edited before it entered it.">' + err + '<span>unattributed</span></span>';
  }
  const sc = stepCost(p);
  const gap = convoTime && convoTime.byPair[turn.pairId] || {};
  const time = (p.duration || 0) + (gap.tools || 0) + (gap.waiting || 0);
  return '<span class="w-meta" data-tip="' + escapeHtml(stepTip(turn, p, gap)) + '">' + err +
    '<span class="w-cost">' + (sc && sc.total > 0 ? escapeHtml(columnCost(sc.total)) : '') + '</span>' +
    '<span class="w-time">' + fmtSpan(time) + '</span></span>';
}
function stepTip(turn, p, gap) {
  const u = turn.usage || {};
  const eff = extractEffort(p.request && p.request.body);
  const sc = stepCost(p);
  const bits = [];
  const a = places().at[turn.pairId];
  bits.push((a ? addrStr(a.ord, a.step) + ' \u00b7 ' : '') + fmtDateTime(new Date(p.request.timestamp * 1000)));
  if (u.model) bits.push('model: ' + shortModel(u.model) + (eff ? ', effort ' + eff.v : ''));
  const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  const t = threadOfPair(turn.pairId);
  const win = t ? ctxWindowOf(t) : 0;
  // The share names its denominator; an unknown window gets no share.
  bits.push('context: ' + fmtCompact(prompt) + (win ? ', ' + pctOf(prompt, win) + ' of a ' + fmtCompact(win) + ' window' : ''));
  if (u.cacheRead) bits.push('from cache: ' + fmtCompact(u.cacheRead));
  bits.push('output: ' + fmtCompact(u.output || 0));
  if (sc && sc.total > 0) bits.push('cost: ' + fmtCost(sc.total));
  bits.push('model time: ' + fmtSpan(p.duration || 0));
  if (p.response && typeof p.response.firstTokenMs === 'number') bits.push('first token: ' + fmtMs(p.response.firstTokenMs));
  if (gap && gap.tools) bits.push('tool time: ' + fmtSpan(gap.tools));
  if (gap && gap.waiting) bits.push('waiting: ' + fmtSpan(gap.waiting));
  return bits.join('\n') + '\n---\n> Enter, or the number in the margin, opens the request';
}

// What an ask came to, under its final answer.
function receipt(L, turn, p) {
  const bits = [L.steps + ' step' + (L.steps === 1 ? '' : 's')];
  if (L.calls) bits.push(L.calls + ' tool call' + (L.calls === 1 ? '' : 's'));
  if (L.errors) bits.push('<span class="err">' + L.errors + ' error' + (L.errors === 1 ? '' : 's') + '</span>');
  if (L.t1 > L.t0) bits.push(fmtSpan(L.t1 - L.t0));
  if (L.cost > 0) bits.push(escapeHtml(fmtCost(L.cost)));
  if (turn.usage && turn.usage.model) bits.push(escapeHtml(shortModel(turn.usage.model)) + pairEffortHtml(p));
  const ci = p ? p._ci || (p._ci = extractCallInfo(p)) : null;
  if (ci && ci.stopReason && ci.stopReason !== 'end_turn') bits.push('<span class="warn">stopped: ' + escapeHtml(ci.stopReason) + '</span>');
  if (p && p.response && p.response.truncated) bits.push('<span class="err">cut off mid-stream</span>');
  if (!p) bits.push('<span title="No captured request matches this reply">unattributed</span>');
  const gap = p && convoTime && convoTime.byPair[turn.pairId] || {};
  return '<div class="receipt"' + (p ? ' data-tip="' + escapeHtml(stepTip(turn, p, gap)) + '"' : '') + '>' + bits.join(' \u00b7 ') + '</div>';
}

// The margin address. On a step it opens the request; on an ask it is the
// link to this place. Both copy as a citation.
function addrLink(t, place, pairId) {
  if (!place || place.ord == null) return '<span class="addr"></span>';
  const a = addrStr(place.ord, place.kind === 'ask' ? 0 : place.step);
  return '<a class="addr" href="' + threadHash(t.key) + '/~' + a + '"' + (pairId ? ' data-open="' + escapeHtml(pairId) + '" title="Open the request behind ' + a + '"' : ' title="Link to ask ' + a + '"') + '>' + a + '</a>';
}

// Harness text inside a user turn is not the human speaking: it comes out as
// notes. What is left is the ask. A slash command reads as the command.
function askParts(blocks) {
  const notes = [], out = [];
  let cmd = '';
  for (const b of blocks || []) {
    if (!b || b.type !== 'text' || typeof b.text !== 'string') { if (b) out.push(b); continue; }
    const hs = harnessSplit(b.text);
    if (hs) notes.push(hs.notes);
    const s = (hs ? hs.human : b.text).trim();
    if (!s) continue;
    const own = { type: 'text', text: s };
    const typed = /^<user_query>\s*([\s\S]*?)\s*<\/user_query>$/.exec(s);
    if (typed) { out.push({ type: 'text', text: typed[1] }); continue; }
    const wrapped = /^<(local-command-caveat|local-command-stdout|command-name|command-message)>/.test(s);
    const said = turnSnippet([own]);
    if (wrapped || !said) {
      notes.push(s);
      if (wrapped && said && !cmd) cmd = said;
    } else out.push(own);
  }
  return { notes, blocks: out, cmd };
}
// Is this note one of the nudges that repeat every step (token budget,
// terminal caveat, output style)? Those are hidden behind a count.
function isNudge(text) { return !harnessNotes(text).injection; }
// A system-role message wraps each note in its own tag; the notes are what
// is inside.
function unwrapNote(text) {
  const hs = harnessSplit(text);
  return hs ? hs.notes + (hs.human ? '\n\n' + hs.human : '') : String(text || '');
}
function noteLine(texts) {
  const live = texts.map(unwrapNote).filter(x => x.trim());
  if (!live.length) return '';
  const nudge = live.every(isNudge);
  if (nudge) convoNudges++;
  return '<div class="note' + (nudge ? ' nudge' : '') + '">' + sysFold(live.join('\n\n')) + '</div>';
}
let convoNudges = 0;

// A result is read inside the call that asked for it. Only one whose call is
// not in this history stands by itself.
function shownWithCall(b, calls) { return !!b && b.type === 'tool_result' && !!calls[b.tool_use_id]; }
// Tools the client declared mid-run (a deferred server connecting): one line.
function toolsAdded(list) {
  const names = list.map(b => {
    const d = (b.tool && (b.tool.definition || b.tool)) || b;
    return d.name || 'unnamed';
  });
  return '<div class="note">' + fold('Harness', names.length + ' tool' + (names.length === 1 ? '' : 's') + ' added \u00b7 ' + names.join(', '), preBlock(formatJson(list)), 'fold-sys') + '</div>';
}

function renderAsk(t, turn, vi, place, ts, opts) {
  const kind = opts.isSummary || continuationSummaryTurn(turn.blocks) ? 'Continuation summary' : place.injected || harnessTurnKind(turn.blocks);
  const open = '<div class="turn turn-user' + (kind ? ' turn-harness' : ' is-ask') + '" data-vi="' + vi + '"' + (ts ? ' data-ts="' + (ts * 1000) + '"' : '') + '>' +
    (place.kind === 'ask' ? addrLink(t, place) : '<span class="addr"></span>') + '<div class="step">';
  if (kind) {
    // Sent with role "user" by the CLI itself: one faint line, never a
    // ground, so it cannot be read as something the human typed.
    let raw = '';
    for (const b of turn.blocks || []) if (b && b.type === 'text' && typeof b.text === 'string') raw += (raw ? '\n\n' : '') + b.text;
    const said = turnSnippet(turn.blocks) || harnessNoteHead(unwrapNote(raw));
    const loose = (turn.blocks || []).filter(b => b && b.type !== 'text' && !shownWithCall(b, opts.calls));
    // Status a client posts behind every tool result is a nudge as well.
    const nudge = !loose.length && (isNudge(unwrapNote(raw)) || (kind === 'context' && loose.length < (turn.blocks || []).filter(b => b && b.type !== 'text').length));
    if (nudge) convoNudges++;
    const name = kind.charAt(0).toUpperCase() + kind.slice(1).replace(/-/g, ' ');
    return (nudge ? open.replace('class="turn', 'class="nudge turn') : open) + '<div class="note">' +
      (nudge || /^(reminder|context)$/.test(kind) ? sysFold(unwrapNote(raw)) : fold(name, said.replace(/\s+/g, ' ').slice(0, 300), textBlock(raw, 'sys-note'), 'fold-sys')) + '</div>' +
      renderBlockRun(loose, (b) => renderBlockS(b, opts.results, false)) + '</div></div>';
  }
  const parts = askParts(turn.blocks.filter(b => !shownWithCall(b, opts.calls)));
  const notes = opts.hoisted ? [] : parts.notes;
  const body = (parts.cmd ? '<div class="ask-cmd mono">' + escapeHtml(parts.cmd) + '</div>' : '') +
    renderBlockRun(parts.blocks, (b) => renderBlockS(b, opts.results, false));
  // A sentence is a heading; a page of instructions is text.
  const words = parts.blocks.reduce((s, b) => s + (b && b.text || ''), '');
  const long = words.length > 220 || words.trim().split('\n').length > 3;
  return open + (body ? '<div class="ask' + (long ? ' long' : '') + '">' + (ts ? '<time class="mono" title="' + fmtDateTime(new Date(ts * 1000)) + '">' + fmtTime(new Date(ts * 1000)).slice(0, 5) + '</time>' : '') + body + '</div>' : '') +
    noteLine(notes) + '</div></div>';
}

// Typed while the agent worked. It belongs to the ask that was running, so
// it has the ask's color and no number.
function renderSaid(turn, vi, place, ts, opts) {
  const notes = [], rest = [];
  for (const b of turn.blocks || []) {
    if (b && b.type === 'text') { for (const p of ctxParts(turn.role, b.text)) if (p.cat === 'inject') notes.push(p.text); }
    else if (b && !shownWithCall(b, opts.calls)) rest.push(b);
  }
  return '<div class="turn is-said" data-vi="' + vi + '"' + (ts ? ' data-ts="' + (ts * 1000) + '"' : '') + '><span class="addr"></span><div class="step"><div class="said"><div class="said-h">You stepped in</div>' +
    renderBlockS({ type: 'text', text: place.said }, opts.results, false) + '</div>' + noteLine(notes) +
    renderBlockRun(rest, (b) => renderBlockS(b, opts.results, false)) + '</div></div>';
}

function renderSessionTurn(t, turn, vi, a, opts) {
  const place = a.at[vi] || {};
  const ts = a.ts[vi] || 0;
  if (place.said) return renderSaid(turn, vi, place, ts, opts);
  if (turn.role === 'user') return renderAsk(t, turn, vi, place, ts, opts);
  const attrs = ' data-vi="' + vi + '"' + (ts ? ' data-ts="' + (ts * 1000) + '"' : '');
  if (turn.role !== 'assistant') {
    // Any other role is harness scope by definition: Claude Code sends its
    // nudges as role "system".
    const texts = [], rest = [];
    for (const b of turn.blocks || []) (b && b.type === 'text' && typeof b.text === 'string' ? texts : rest).push(b && b.type === 'text' ? b.text : b);
    const line = noteLine(texts);
    const added = rest.filter(b => b && b.type === 'tool_addition');
    const more = (added.length ? toolsAdded(added) : '') + renderBlockRun(rest.filter(b => added.indexOf(b) === -1), (b) => renderBlockS(b, opts.results, false));
    return '<div class="turn turn-sys' + (!more && line.indexOf('class="note nudge"') !== -1 ? ' nudge' : '') + '"' + attrs + '><span class="addr"></span><div class="step">' + line + more + '</div></div>';
  }
  const p = turn.pairId ? pairOf(turn.pairId) : null;
  const ci = p ? p._ci || (p._ci = extractCallInfo(p)) : null;
  // The last step so far of a loop still running (or cut) is not an answer.
  const isFinal = place.kind === 'final' && !(ci && ci.stopReason === 'tool_use');
  const L = a.loops[place.ord];
  const meta = isFinal ? '' : stepMeta(turn, opts.results);
  // Group the plain calls that sit next to each other; the last line of the
  // step carries its numbers.
  const units = [];
  // Reasoning the provider sealed has no words to read. It is said only when
  // the step has nothing else; the request beside the text still shows it.
  const sealed = b => b.type === 'redacted_thinking' || (b.type === 'thinking' && b.thinking === '(encrypted reasoning)');
  const blocks = (turn.blocks || []).filter(Boolean), open = blocks.filter(b => !sealed(b));
  for (const b of open.length ? open : blocks) {
    const call = b.type === 'tool_use' || b.type === 'server_tool_use';
    const last = units[units.length - 1];
    if (call && !isNotable(b) && last && last.kind === 'work') { last.list.push(b); continue; }
    units.push(call && !isNotable(b) ? { kind: 'work', list: [b] } : { kind: call ? 'call' : 'block', list: [b] });
  }
  let metaAt = -1;
  for (let i = units.length - 1; i >= 0 && metaAt < 0; i--) if (units[i].kind !== 'block') metaAt = i;
  let inner = '', images = [];
  const flush = () => { if (images.length) { inner += renderGallery(images); images = []; } };
  units.forEach((u, i) => {
    if (u.kind === 'block' && u.list[0].type === 'image') { images.push(u.list[0]); return; }
    flush();
    if (u.kind === 'work') inner += workFold(u.list, opts.results, i === metaAt ? meta : '');
    else inner += renderBlockS(u.list[0], opts.results, true, i === metaAt ? meta : '');
  });
  flush();
  if (!inner) inner = '<div class="block-note">' + ((turn.blocks || []).length ? 'Thought, said nothing' : 'Empty reply') + '</div>';
  return '<div class="turn turn-assistant' + (isFinal ? ' final' : '') + (turn.pairId === stepId && stepId ? ' picked' : '') + '"' + attrs + (turn.pairId ? ' data-pair="' + escapeHtml(turn.pairId) + '"' : '') + '>' +
    addrLink(t, place, p ? turn.pairId : '') + '<div class="step">' + inner + (isFinal && L ? receipt(L, turn, p) : '') + '</div></div>';
}

// The one line above the conversation: everything the model was handed
// before the human said a word. Closed it is a tally, open it is the text.
function renderSetup(t, notes) {
  const bits = [];
  let body = '';
  if (t.system) {
    const sys = typeof t.system === 'string' ? [{ text: t.system }] : t.system;
    let n = 0;
    for (const b of Array.isArray(sys) ? sys : []) n += ((b && b.text) || '').length;
    if (n) { bits.push('system prompt ' + fmtCompact(n) + ' chars'); body += renderSystem(t.system); }
  }
  if (t.tools && t.tools.length) { bits.push(t.tools.length + ' tools'); body += renderTools(t.tools); }
  for (const text of notes) {
    const h = harnessNotes(text);
    for (const n of h.notes) bits.push((n.kind === 'note' ? 'injected context' : n.kind) + ' ' + fmtCompact(n.chars));
    body += sysFold(text);
  }
  if (!body) return '';
  return '<div class="turn setup"><span class="addr"></span><div class="step">' + fold('Setup', bits.join(' \u00b7 '), body, 'setup-fold') + '</div></div>';
}

// ---- Live tail ----
// The conversation pane behaves like tail -f: opening a session live
// (including a page refresh) lands on the newest turn, re-renders stick
// to the bottom while you're there, and never yank the view while you're
// reading history: new steps are counted on a line under the text instead. Snapshots
// open at the top: reviewing a finished session is reading, not tailing.
let convoKey = null;   // thread key currently rendered in the convo pane
let convoTime = null;  // threadTimeSplit of that thread (step lines read it)
const TAIL_SLACK = 60; // px from the bottom that still counts as tailing

function convoAtBottom() {
  return convoEl.scrollHeight - convoEl.scrollTop - convoEl.clientHeight < TAIL_SLACK;
}
// Jumps are instant, like everything else here: the only thing on the page
// that moves by itself is the live dot.
function convoScrollTo(top) { convoEl.scrollTop = top; }
function convoToBottom() {
  convoEl.scrollTop = convoEl.scrollHeight;
  tailPill.classList.remove('show');
}
tailPill.onclick = () => {
  convoScrollTo(convoEl.scrollHeight);
  tailPill.classList.remove('show');
};
convoEl.addEventListener('scroll', () => {
  if (convoAtBottom()) tailPill.classList.remove('show');
  rpQueueSyncRead();
});

// ---- the bar <-> convo sync (replay-stage.md rev 4) ----
// The READING marker: the topmost visible turn's wall-clock, marked on
// the strip through the same scale as every other position. It moves
// only under the reader's own scroll (the scrollbar-thumb exemption in
// the motion budget) and hides while replaying — the playhead owns
// position there.
// The OUTLINE follows the reader too (item 17): the row for the turn at
// the conversation's reading position wears .cur. Turn nodes in the
// convo are the same vis order the rail's data-turn indexes, so the
// topmost visible .turn IS the row to light; harness turns render in
// the convo but not on the rail, so the last row at or before that
// index takes it.
function readingTurn(sel) {
  if (!convoEl.querySelectorAll) return null;
  const cbox = convoEl.getBoundingClientRect ? convoEl.getBoundingClientRect() : null;
  for (const el of convoEl.querySelectorAll(sel)) {
    if (!cbox || !el.getBoundingClientRect) return el;
    const r = el.getBoundingClientRect();
    if (r.height && r.bottom - cbox.top > 24) return el;
  }
  return null;
}
function readingStep() { return readingTurn('.turn[data-pair]'); }
function syncOutlineCur() {
  if (!threadsEl.querySelectorAll) return;
  const at = readingTurn('.turn[data-vi]');
  const vi = at ? +at.dataset.vi : -1;
  let cur = null;
  for (const row of threadsEl.querySelectorAll('.orow[data-turn]')) {
    if (vi >= 0 && +row.dataset.turn <= vi) cur = row;
    row.classList.remove('cur');
  }
  if (cur) cur.classList.add('cur');
  tapeSync(vi);
}
let rpReadQueued = false;
function rpSyncRead() {
  if (!rpRead || !rpRead.style) return;
  if (replay.active || view !== 'session') { rpRead.style.display = 'none'; return; }
  const sc = rpScale();
  if (!sc || !convoEl.querySelectorAll) { rpRead.style.display = 'none'; return; }
  const at = readingTurn('.turn[data-ts]');
  const ts = at ? parseFloat(at.dataset.ts) : 0;
  if (!ts) { rpRead.style.display = 'none'; syncOutlineCur(); return; }
  syncOutlineCur();
  const frac = Math.min(1, Math.max(0, scaleX(sc, ts) / sc.px));
  rpRead.style.left = (frac * 100).toFixed(3) + '%';
  rpRead.style.display = 'block';
  // The turn block under the reading position lights — the sync made
  // visible on the block itself. A class flip under the reader's own
  // scroll: no motion.
  if (rpBody.querySelectorAll) {
    for (const b of rpBody.querySelectorAll('.rp-span.rp-turn')) {
      const on = ts >= parseFloat(b.dataset.t0) - 0.5 && ts <= parseFloat(b.dataset.t1) + 0.5;
      b.classList.toggle('cur', on);
    }
  }
}
function rpQueueSyncRead() {
  // A hidden tab never fires rAF — sync now so the marker is right the
  // moment the reader comes back, instead of one frame stale.
  if (typeof requestAnimationFrame !== 'function' || document.hidden) { rpSyncRead(); return; }
  if (rpReadQueued) return;
  rpReadQueued = true;
  requestAnimationFrame(() => { rpReadQueued = false; rpSyncRead(); });
}

// ---- Jumps ----
// Everything that moves the reader lands the same way: the target's top just
// under the pane's edge. g G s j k u p, the outline, the tape and an address
// in the URL all come through here.
function convoLand(el, instant) {
  if (!el || !el.getBoundingClientRect) return;
  const top = convoEl.scrollTop + el.getBoundingClientRect().top - convoEl.getBoundingClientRect().top - 12;
  if (instant) convoEl.scrollTop = top; else convoScrollTo(top);
  if (!convoAtBottom()) return;
  tailPill.classList.remove('show');
}
function convoToTurn(vi, instant) {
  if (convoEl.querySelector) convoLand(convoEl.querySelector('.turn[data-vi="' + vi + '"]'), instant);
}
function convoJump(act) {
  if (act === 'top') { convoEl.scrollTop = 0; return; }
  if (act === 'bottom') { convoToBottom(); return; }
  if (act === 'sys') {
    const el = convoEl.querySelector('.setup-fold');
    if (el) { el.open = true; convoLand(el, true); }
    return;
  }
  const cbox = convoEl.getBoundingClientRect();
  const dir = act === 'uprev' || act === 'tprev' ? -1 : 1;
  let target = null;
  for (const el of convoEl.querySelectorAll(act === 'uprev' || act === 'unext' ? '.turn.is-ask' : '.turn[data-pair], .turn.is-ask')) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    const rel = r.top - cbox.top - 12;
    if (dir > 0) { if (rel > 6) { target = el; break; } }
    else { if (rel < -6) target = el; else break; }
  }
  convoLand(target, true);
}

// A click on the bar outside replay jumps the CONVERSATION to the last
// turn at or before that instant — the outline's own jump, keyed by
// time. The bar is the minimap; replay entry stays on ⏵ / the keyboard.
// head: land on the FIRST turn at that instant, not the last — a turn
// block's prompt shares its timestamp with the harness turns the same
// request carried (the hook output, the reminders), and the reader who
// clicked the block wants the prompt, not the last banner before the
// reply.
function rpJumpConvoTo(t, head) {
  if (!convoEl.querySelectorAll) return;
  let target = null;
  for (const el of convoEl.querySelectorAll('.turn[data-ts]')) {
    const ts = parseFloat(el.dataset.ts);
    if (head) { if (ts >= t - 0.5) { target = el; break; } continue; }
    if (ts <= t + 0.5) target = el; else break;
  }
  if (!target) return;
  convoLand(target);
  rpQueueSyncRead();
}

// The margin address of a step opens its request in place; the outline row
// stays a jump. Modified clicks keep the browser's own link behaviour.
convoEl.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('a.addr[data-open]') : null;
  if (!el || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  history.replaceState(null, '', el.getAttribute('href'));
  openEvidence(el.dataset.open);
});

try { document.body.classList.toggle('show-notes', localStorage.getItem('cctrace-notes') === '1'); } catch (_) {}
function toggleNotes() {
  const on = document.body.classList.toggle('show-notes');
  try { localStorage.setItem('cctrace-notes', on ? '1' : '0'); } catch (_) {}
  const b = $id('notes-toggle');
  if (b) b.textContent = notesLabel();
}
function notesLabel() {
  return convoNudges + ' harness note' + (convoNudges === 1 ? '' : 's') + (document.body.classList.contains('show-notes') ? ' shown, hide' : ' hidden, show');
}

function threadsCost() { let sum = 0; for (const p of pairs) if (p._cat === 'messages') { const c = stepCost(p); if (c) sum += c.total; } return sum; }
// What this thread is, in one line: who answered, what it came to, what went
// wrong. Each figure's breakdown is its hover.
function threadFacts(t) {
  const u = t.usage;
  const fact = (html, tip, cls) => '<span class="fact' + (cls ? ' ' + cls : '') + '"' + (tip ? ' title="' + escapeHtml(tip) + '"' : '') + '>' + html + '</span>';
  const out = [];
  const extra = Math.max(0, Object.keys(t.models || {}).length - 1);
  const wf = threadWireFacts(t, t.model);
  out.push(fact(escapeHtml(shortModel(t.model || '?')) + (extra ? ' +' + extra : '') + effortHtml(wf.effs.join(' / ')),
    'model\n' + (modelTitle(t) || 'id: ' + (t.model || '?')) + (wf.effs.length ? '\neffort requested: ' + wf.effs.join(' / ') : '') + (wf.ctx1m ? '\ncontext: 1m (anthropic-beta context-1m)' : ''), 'fact-model'));
  if (u.cost) {
    const all = threadsCost();
    out.push(fact(escapeHtml(fmtCost(u.cost)) + (all > u.cost * 1.005 ? ' of ' + escapeHtml(fmtCost(all)) : ''), 'cost\nEstimated at list price over this thread\u2019s requests' + (all > u.cost * 1.005 ? '\nThe rest is subagents, other threads and the client\u2019s background calls' : '')));
  }
  out.push(fact(u.requests + ' request' + (u.requests === 1 ? '' : 's')));
  const prompt = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  out.push(fact(fmtCompact(prompt) + ' in' + (u.cacheRead ? ', ' + Math.round(u.cacheRead / prompt * 100) + '% cached' : ''),
    'prompt tokens\nuncached: ' + (u.input || 0).toLocaleString() + '\ncache read: ' + (u.cacheRead || 0).toLocaleString() + '\ncache write: ' + (u.cacheWrite || 0).toLocaleString(), u.cacheWrite && !u.cacheRead ? 'warn' : ''));
  out.push(fact(fmtCompact(u.output || 0) + ' out', 'output tokens: ' + (u.output || 0).toLocaleString()));
  if (convoTime.steps > 1) {
    out.push(fact(fmtSpanCoarse(convoTime.wall), 'where the time went\nmodel: ' + fmtSpan(convoTime.model) +
      (convoTime.tools ? '\ntools: ' + fmtSpan(convoTime.tools) : '') + (convoTime.waiting ? '\nwaiting: ' + fmtSpan(convoTime.waiting) : '') +
      (convoTime.between ? '\nbetween turns: ' + fmtSpan(convoTime.between) : '') + '\n---\nFrom wire timestamps alone. Tools is the gap from a reply that called tools to the next request.'));
  }
  // A failed request and a failed tool call are different problems.
  if (u.wireErrors) out.push(fact(u.wireErrors + ' failed request' + (u.wireErrors === 1 ? '' : 's'), 'requests that failed\n' + u.wireErrors + ' of ' + u.requests + ': no response, HTTP 4xx/5xx, or an in-stream error', 'err'));
  if (u.truncated) out.push(fact(u.truncated + ' cut off', 'streams the upstream dropped mid-response', 'err'));
  if (u.toolErrors) out.push(fact(u.toolErrors + ' tool error' + (u.toolErrors === 1 ? '' : 's'), 'tool errors\n' + u.toolErrors + ' of ' + u.toolUses + ' tool calls returned an error', 'err'));
  if (u.rewound) out.push(fact(u.rewound + ' superseded', 'Exchanges that left the history: /rewind, an edited message, or an injected exchange. Their requests are kept.'));
  if (u.unattributed) out.push(fact(u.unattributed + ' unplaced', 'Requests whose reply matches no turn in the reconstruction'));
  return out.join('');
}

function renderConvoPane(t) {
  convoEl.classList.toggle('not-you', !!(t && t.agentOf));
  const sameThread = convoKey === t.key;
  const stick = sameThread && convoAtBottom();
  const prevTop = convoEl.scrollTop;
  const prevHeight = convoEl.scrollHeight;
  // Fold state survives re-renders positionally: turns only mutate at the
  // tail, so details N is the same fold before and after.
  const foldState = sameThread
    ? Array.prototype.map.call(convoEl.querySelectorAll('details'), d => d.open)
    : null;
  convoTime = threadTimeSplit(t, pairOf);
  const a = threadAddr(t);
  convoNudges = 0;
  // One string per top-level node, so a live re-render patches only the
  // nodes whose html changed (applyConvoParts).
  const parts = [];
  const wide = (cls, inner, tip) => '<div class="turn turn-mark ' + cls + '"' + (tip ? ' title="' + escapeHtml(tip) + '"' : '') + '><span class="addr"></span><div class="step">' + inner + '</div></div>';
  const wire = (id, label) => '<a href="#/p/' + encodeURIComponent(id) + '">' + label + '</a>';
  if (t.agentOf) {
    parts.push(wide('agent-note', 'Subagent' + (t.agentOf.agentType ? ' ' + escapeHtml(t.agentOf.agentType) : '') + (t.agentOf.description ? ': ' + escapeHtml(t.agentOf.description) : '') +
      ', dispatched by <a href="' + threadHash(t.agentOf.thread) + '"' +
      ' data-key="' + escapeHtml(t.agentOf.thread) + '" data-tuid="' + escapeHtml(t.agentOf.toolUseId || '') + '"' +
      ' onclick="return jumpToParent(event, this)">its parent</a>'));
  }
  // The instructions ride on the first ask; they belong to the setup line.
  const first = a.vis.findIndex(x => x.role === 'user' && !harnessTurnKind(x.blocks));
  const firstNotes = first >= 0 ? askParts(a.vis[first].blocks).notes : [];
  parts.push(renderSetup(t, firstNotes));
  // Marks sit at their position in the FULL turn list: superseded exchanges,
  // compactions and rewinds, runs of failed requests.
  const rewoundAt = {}, compactAt = {}, failedAt = {}, sumTurnAt = {}, epochAt = {};
  for (const r of (t.rewound || [])) (rewoundAt[r.at] = rewoundAt[r.at] || []).push(r.pairId);
  for (const c of (t.compactions || [])) {
    (compactAt[c.at] = compactAt[c.at] || []).push(c);
    // The turn AT a rewrite boundary is the injected summary, known by
    // position rather than by matching harness strings.
    if (c.mode === 'rewrite') sumTurnAt[c.at] = 1;
  }
  for (const e of (t.failed || [])) {
    const at = Math.max(0, Math.min(e.at, t.turns.length));
    (failedAt[at] = failedAt[at] || []).push(e);
  }
  const eps = t.epochs || [];
  for (let i = 1; i < eps.length; i++) epochAt[eps[i].from] = eps[i];
  const failLine = (list) => wide('mark-err', wire(list[0].pairId, list.length > 1 ? list.length + ' failed requests' : 'Failed request') + (list[0].status ? ' \u00b7 ' + escapeHtml(list[0].status) : ''),
    'No reply from these requests entered the conversation: retries at the same point in the history.');
  let vi = 0;
  t.turns.forEach((turn, ti) => {
    for (const c of compactAt[ti] || []) {
      const rw = c.mode === 'rewind';
      parts.push(wide('mark-cut', wire(c.pairId, rw ? 'History stepped back' : 'Context compacted') + ' \u00b7 ' + c.fromTurns + ' to ' + c.toTurns + ' messages',
        rw ? 'Rewound by /rewind or an edited message. The turns above left the history; their requests are kept.'
          : (c.mode === 'rewrite' ? 'The history was replaced by a continuation summary' : 'Older messages were folded, the recent tail kept') + '. Everything above survives only in that form.'));
    }
    for (const pid of rewoundAt[ti] || []) {
      parts.push(wide('mark-sup', wire(pid, 'A request that left the conversation'), 'What it said is not in the history any more: /rewind, an edited message, or an exchange the client put in. The request is kept.'));
    }
    if (failedAt[ti]) parts.push(failLine(failedAt[ti]));
    if (turn.toolResultsOnly) return; // results fold into their tool_use
    if (epochAt[vi] !== undefined) {
      parts.push(wide('mark-model', 'Model changed to ' + escapeHtml(shortModel(epochAt[vi].model) || '?') + effortHtml(threadWireFacts({ turns: a.vis.slice(epochAt[vi].from, epochAt[vi].to + 1) }, epochAt[vi].model).effs.join(' / ')),
        'A /model switch: the same conversation, answered by a different model from here.'));
    }
    try { parts.push(renderSessionTurn(t, turn, vi, a, { results: a.results, calls: a.calls, isSummary: !!sumTurnAt[ti], hoisted: vi === first })); }
    catch (e) { parts.push(brokenItem('turn', turn && turn.pairId, e)); }
    vi++;
  });
  if (failedAt[t.turns.length]) parts.push(failLine(failedAt[t.turns.length]));
  const facts = threadFacts(t) + (convoNudges ? '<button class="fact fact-btn" id="notes-toggle" onclick="toggleNotes()" title="Harness notes&#10;The nudges the CLI repeats on almost every step: token budget, terminal caveat, output style.">' + notesLabel() + '</button>' : '');
  if (sessionChips.innerHTML !== facts) sessionChips.innerHTML = facts;
  const said = a.vis.filter(x => x.role === 'assistant').length;
  applyConvoParts(t, parts, foldState, sameThread);
  convoKey = t.key;
  if (!sameThread) {
    convoEl.scrollTop = IS_READING ? 0 : convoEl.scrollHeight;
    tailPill.classList.remove('show');
    tailSeen = said;
  } else if (stick) {
    convoToBottom();
    tailSeen = said;
  } else {
    convoEl.scrollTop = prevTop;
    // "New" means the live tail moved. Replay reveals are the cursor's
    // doing, not new activity.
    if (convoEl.scrollHeight > prevHeight && !replay.active) {
      const n = said - tailSeen;
      tailPill.textContent = n > 0 ? n + ' new step' + (n === 1 ? '' : 's') + ' below' : 'New activity below';
      tailPill.classList.add('show');
    }
  }
}
window.toggleNotes = toggleNotes;
let tailSeen = 0; // steps on the page when the reader was last at the end

// Apply the parts array to the pane. Same thread + aligned node counts
// = patch mode: only nodes whose html changed are replaced, so the DOM
// the user is READING — an expanded final response, a text selection,
// an opened fold — is never rebuilt by a live pair landing elsewhere
// in the conversation (turns only mutate at the tail). Anything else
// (thread switch, mid-stream inserts shifting alignment, headless test
// stubs without a children list) falls back to the full innerHTML
// rewrite with the positional fold restore.
let convoParts = null; // per-node html of the last render, patch baseline
function applyConvoParts(t, rawParts, foldState, sameThread) {
  const parts = rawParts.filter(s => s); // renderSystem may yield ''
  const canPatch = sameThread && convoParts && convoEl.replaceChild &&
    convoEl.children && convoEl.children.length === convoParts.length;
  if (!canPatch) {
    convoEl.innerHTML = parts.join('');
    if (foldState) {
      const details = convoEl.querySelectorAll('details');
      for (let i = 0; i < details.length && i < foldState.length; i++) details[i].open = foldState[i];
    }
    convoParts = parts;
    tipDetachedGuard();
    sfindAgain();
    return;
  }
  const n = Math.min(convoParts.length, parts.length);
  for (let i = 0; i < n; i++) {
    if (convoParts[i] === parts[i]) continue;
    const tmp = document.createElement('div');
    tmp.innerHTML = parts[i];
    const nu = tmp.firstElementChild;
    if (!nu) continue;
    // Carry the replaced node's own fold state across, positionally.
    const old = convoEl.children[i];
    const of_ = old.querySelectorAll('details'), nf = nu.querySelectorAll('details');
    for (let j = 0; j < of_.length && j < nf.length; j++) nf[j].open = of_[j].open;
    // Expand state rides along too: a block the reader expanded must not
    // snap back when its node re-renders.
    const oc = old.querySelectorAll('.msg-box'), nc = nu.querySelectorAll('.msg-box');
    for (let j = 0; j < oc.length && j < nc.length; j++) {
      if (oc[j].classList.contains('open') && !nc[j].classList.contains('open')) {
        const btn = nc[j].querySelector(':scope > .msg-box-h > .msg-box-x');
        if (btn) window.toggleBox(btn);
      }
    }
    convoEl.replaceChild(nu, old);
  }
  for (let i = convoParts.length; i < parts.length; i++) {
    const tmp = document.createElement('div');
    tmp.innerHTML = parts[i];
    if (tmp.firstElementChild) convoEl.appendChild(tmp.firstElementChild);
  }
  while (convoEl.children.length > parts.length) convoEl.removeChild(convoEl.lastElementChild);
  convoParts = parts;
  tipDetachedGuard();
  sfindAgain();
}
