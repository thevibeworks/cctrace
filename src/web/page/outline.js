// ---- The outline ----
// The run as a list of places: asks, and under each the steps it took. ONE
// row grammar for everything that can appear in it: an address, a line of
// words, and at the right edge a state, only when there is one to report.
// Numbers live in the hover; an outline row's job is to say WHICH step.

// Notable-event glyphs for conversation folds: a bolt for skills, a
// plug for MCP; subagent spawns use the branch (they ARE a thread).
const ICON_SKILL = '<svg class="sico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.5L3.5 9H7l-1 5.5L11.5 7H8z"/></svg>';
const ICON_MCP = '<svg class="sico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5.5 1.5v3.5M10.5 1.5v3.5M3.5 5h9v2.5a4.5 4.5 0 01-9 0zM8 12v2.5"/></svg>';
// Lucide "brain": Claude Code's persistent memory.
const ICON_MEMORY = UI_ICONS.brain;
// What a memory operation says, wherever it is named: "Memory · write ·
// fold-bytes-not-analysis.md" — the store, the verb, the note.
function memoryLabel(mem) {
  return 'Memory \u00b7 ' + mem.op + ' \u00b7 ' + mem.file;
}

// URL form of a thread key: '<sid8>|<grouping>'. Internal state keeps
// full keys; only what lands in the location hash is shortened.
function shortKeyStr(key) {
  const cut = (key || '').indexOf('|');
  if (cut <= 0) return key || '';
  return key.slice(0, Math.min(8, cut)) + key.slice(cut);
}
function threadHash(key) {
  return '#/session' + (key ? '/' + encodeURIComponent(shortKeyStr(key)) : '');
}

// A thread's turn count in working-loop units (user request → agent
// work → final response) — what a human means by "12 turns", and the
// same numbering the outline's ordinals use.
function loopCountOf(t) {
  return loopTurns((t.turns || []).filter(x => !x.toolResultsOnly)).length;
}

// The row. text and state are trusted HTML; everything else is escaped here.
function orow(o) {
  return '<a class="orow ' + o.cls + '" href="' + o.href + '"' +
    (o.key ? ' data-key="' + escapeHtml(o.key) + '"' : '') +
    (o.vi != null ? ' data-turn="' + o.vi + '"' : '') +
    (o.pair ? ' data-pair="' + escapeHtml(o.pair) + '"' : '') +
    (o.fold != null ? ' data-fold="' + o.fold + '"' : '') +
    (o.tip ? ' data-tip="' + escapeHtml(o.tip) + '"' : '') + '>' +
    '<span class="oa">' + (o.addr || '') + '</span>' +
    '<span class="ot">' + o.text + '</span>' + (o.state || '') + '</a>';
}
function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
function clip(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '\u2026' : s; }

// An assistant turn with no text block is a pure tool-call turn — the
// agent acted without narrating. Name what it did instead of a dead
// "tools\u2026": same vocabulary as the convo folds (Task/skill/mcp/plain
// tool name), deduped, capped. The rail should narrate the agent's
// actions, which is cctrace's whole job.
// Returns HTML (caller must NOT re-escape): "ToolName object" items, the
// name colorized via .tname — tools are the agent's verbs, so they wear
// the same color as the request METHOD column; args say what was acted
// on (file workspace-relative, Bash's own intent line, skill name).
function turnToolLabel(turn) {
  const items = [];
  const seen = {};
  const ws = wsRoot();
  for (const b of turn.blocks || []) {
    if (!b || (b.type !== 'tool_use' && b.type !== 'server_tool_use')) continue;
    const n = b.name || '?';
    const i = b.input || {};
    let name = n, args = '', ncls = 'tname';
    const mem = memoryOp(n, i);
    if (mem) {
      // The agent's persistent memory reads as itself on the rail too.
      ncls = 'tname tname-mem';
      name = 'Memory';
      args = mem.op + ' \u00b7 ' + mem.file;
    }
    // Spawn shape only (subagent_type / prompt): task-tracking
    // TaskCreate {subject} falls through to the generic preview.
    else if (SPAWN_TOOLS[n] && (i.subagent_type || typeof i.prompt === 'string')) {
      // The real tool name (Task/Agent) + who was spawned for what —
      // a bare "Task" said nothing when the subagent thread wasn't
      // linked (no branch row). Purple name: spawns are notable.
      ncls = 'tname tname-agent';
      args = (i.subagent_type || '') +
        (i.subagent_type && i.description ? ' \u00b7 ' : '') + (i.description || '');
    }
    else if (n === 'Skill') { name = 'skill'; args = i.skill || i.command || ''; }
    else if (n.lastIndexOf('mcp__', 0) === 0) { name = 'mcp'; args = n.slice(5).split('__')[0]; }
    else if (n === 'Read' || n === 'Write' || n === 'Edit' || n === 'MultiEdit' || n === 'NotebookEdit') {
      // Name WHAT was touched, workspace-relative — "Edit(src/ui.ts)"
      // says more than "Edit". Dedupe is per tool+file.
      args = wsPath(i.file_path || i.notebook_path, ws) || '';
    }
    // Bash: the model's own intent line beats the raw command; the
    // command itself stays in the convo fold. Paths relativize.
    else if (n === 'Bash') args = typeof i.description === 'string' && i.description ? i.description : wsRelText(String(i.command || ''), ws).slice(0, 60);
    else if (n === 'Grep') args = i.pattern || '';
    else {
      // Everything else (Glob, WebFetch, SlashCommand, AskUserQuestion,
      // ExitPlanMode, TaskUpdate, Workflow, MCP resources, ...) takes
      // its one-line preview — one vocabulary with the convo folds.
      args = toolPreview(n, i, ws);
      if (args.length > 60) args = args.slice(0, 59) + '\u2026';
    }
    const key = name + '(' + args + ')';
    if (seen[key]) continue;
    seen[key] = 1;
    items.push('<span class="' + ncls + '">' + escapeHtml(name) + '</span>' + (args ? ' ' + escapeHtml(args) : ''));
  }
  if (!items.length) return '';
  return items.slice(0, 3).join(', ') + (items.length > 3 ? ', +' + (items.length - 3) : '');
}

// The rows of one thread, in timeline order. Marks (a compaction, a
// superseded exchange, a run of failed requests, a model change) sit where
// they happened and are never folded away: captured data does not disappear.
function turnRows(t) {
  const a = threadAddr(t);
  const vis = a.vis;
  const supAt = {}, compAt = {}, errAt = {}, sumVisAt = {};
  const fullToVis = [];
  {
    let vi = 0;
    for (const turn of t.turns) { fullToVis.push(vi); if (!turn.toolResultsOnly) vi++; }
    fullToVis.push(vi);
    const at = (i) => fullToVis[Math.min(Math.max(0, i), fullToVis.length - 1)];
    for (const r of (t.rewound || [])) (supAt[at(r.at)] = supAt[at(r.at)] || []).push(r.pairId);
    for (const c of (t.compactions || [])) {
      (compAt[at(c.at)] = compAt[at(c.at)] || []).push(c);
      if (c.mode === 'rewrite') sumVisAt[at(c.at)] = 1;
    }
    for (const e of (t.failed || [])) (errAt[at(e.at)] = errAt[at(e.at)] || []).push(e);
  }
  const wireHref = (id) => '#/p/' + encodeURIComponent(id);
  const supRow = (pid) => {
    const p = pairOf(pid);
    if (!p) return '';
    const hist = Array.isArray((p.request.body || {}).messages) ? p.request.body.messages : [];
    let prompt = '';
    for (let i = hist.length - 1; i >= 0 && !prompt; i--) {
      if (hist[i] && hist[i].role === 'user') prompt = turnSnippet(normalizeTurns([hist[i]])[0].blocks);
    }
    return orow({ cls: 'orow-sup', href: wireHref(pid), text: prompt ? escapeHtml(prompt.slice(0, 120)) : 'Left the conversation',
      state: '<span class="os">taken back</span>',
      tip: (prompt ? clip(prompt, 400) + '\n---\n' : '') + 'Left the conversation\n' + fmtDateTime(new Date(p.request.timestamp * 1000)) +
        '\nIt left the conversation history: /rewind, an edited message, or an injected exchange. The request is kept.\n---\n> opens the request' });
  };
  const compRow = (c) => {
    const p = pairOf(c.pairId);
    const total = (x) => { const u = extractCallInfo(x); return (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0); };
    const post = p ? total(p) : 0;
    let pre = 0;
    for (const pid of t.pairIds) {
      const x = pairOf(pid);
      if (x && (!p || x.request.timestamp < p.request.timestamp)) pre = Math.max(pre, total(x));
    }
    // A rewind is the same break with the honest word: history was cut back
    // to an earlier point and regrew. Nothing above it was summarized.
    const rw = c.mode === 'rewind';
    return orow({ cls: 'orow-cut', href: wireHref(c.pairId), text: rw ? 'Rewound' : 'Compacted',
      state: '<span class="os">' + (pre && post ? fmtCompact(pre) + ' to ' + fmtCompact(post) : c.fromTurns + ' to ' + c.toTurns + ' messages') + '</span>',
      tip: (rw ? 'Rewound: history stepped back' : 'Compacted: context rewritten') + (p ? '\n' + fmtDateTime(new Date(p.request.timestamp * 1000)) : '') +
        '\nmessages: ' + c.fromTurns + ' to ' + c.toTurns + (pre && post ? '\ncontext: ' + fmtCompact(pre) + ' to ' + fmtCompact(post) + ' tokens' : '') + '\n' +
        (rw ? '/rewind or an edited message: the conversation resumed from an earlier point.'
          : c.mode === 'rewrite' ? 'The history was replaced by a continuation summary.' : 'Older messages were folded, the recent tail kept verbatim.') +
        '\n---\n> opens the first request after it' });
  };
  // A 429 retry storm is one row where it happened, not twenty at the end.
  const errRow = (list) => {
    const stat = {}, types = {};
    for (const e of list) {
      stat[e.status ? String(e.status) : 'no response'] = 1;
      const p = pairOf(e.pairId);
      const ty = p && p.response && p.response.body && p.response.body.error && p.response.body.error.type;
      if (ty) types[ty] = 1;
    }
    const label = (list.length > 1 ? list.length + ' failed requests' : 'Failed request') + ' \u00b7 ' + Object.keys(stat).join('/') +
      (Object.keys(types).length === 1 ? ' ' + Object.keys(types)[0] : '');
    return orow({ cls: 'orow-err', href: wireHref(list[0].pairId), text: escapeHtml(label),
      tip: label + '\nNo reply from these entered the conversation: retries at the same point.\n---\n> opens the first of them' });
  };
  // A subagent attaches to the step that dispatched it. Past three on one
  // step the rest sit behind a count: a fan-out of twenty must not bury the
  // step that ordered it.
  const AGENTS_SHOWN = 3;
  const agentRows = (turn, vi) => {
    const rows = [];
    for (const b of turn.blocks || []) {
      if (!b || b.type !== 'tool_use' || !SPAWN_TOOLS[b.name] || !b.id) continue;
      for (const m of agentThreadMeta[b.id] || []) rows.push(agentRow(m.t, m.stats));
    }
    const key = t.key + '#b' + vi;
    if (rows.length <= AGENTS_SHOWN || branchOpen[key]) return rows.join('');
    return rows.slice(0, AGENTS_SHOWN).join('') +
      '<button class="orow orow-more" data-branch="' + escapeHtml(key) + '"><span class="oa"></span><span class="ot">' + (rows.length - AGENTS_SHOWN) + ' more subagents</span></button>';
  };
  const eps = t.epochs || [];
  const epAt = {};
  for (let i = 1; i < eps.length; i++) epAt[eps[i].from] = eps[i];
  const epRow = (e) => orow({ cls: 'orow-model', href: threadHash(t.key), key: t.key, vi: e.from,
    text: escapeHtml(shortModel(e.model) || '?') + effortHtml(threadWireFacts({ turns: vis.slice(e.from, e.to + 1) }, e.model).effs.join(' / ')),
    state: '<span class="os">model</span>',
    tip: 'Model changed to ' + (e.model || 'unknown') + '\nA /model switch: same conversation, a different model from here.' });
  const spoken = (v) => vis[v] && (vis[v].role === 'user' || vis[v].role === 'assistant' || (a.at[v] || {}).said);
  const marksAt = (vi) => (compAt[vi] || []).map(compRow).join('') + (supAt[vi] || []).map(supRow).join('') + (errAt[vi] ? errRow(errAt[vi]) : '');
  let html = '';
  for (let vi = 0; vi < vis.length; vi++) {
    html += marksAt(vi);
    if (epAt[vi]) html += epRow(epAt[vi]);
    if (!spoken(vi)) continue; // harness notes read in the conversation
    const turn = vis[vi];
    const place = a.at[vi] || {};
    const L = place.ord != null ? a.loops[place.ord] : null;
    const isHead = place.kind === 'ask' || (L && L.head == null && L.first === vi);
    const folded = L && foldedTurns[t.key + '#' + place.ord];
    if (folded && !isHead) continue;
    const addr = place.kind === 'ask' || place.step ? addrStr(place.ord, place.kind === 'ask' ? 0 : place.step) : '';
    const hidden = folded ? L.members.filter(spoken).length - (place.kind === 'ask' ? 0 : 1) : 0;
    const canFold = isHead && L && L.members.filter(spoken).length > (place.kind === 'ask' ? 0 : 1);
    const foldCtl = canFold ? '<span class="ofold" title="' + (folded ? 'Show' : 'Hide') + ' the steps under this ask">' + (folded ? hidden : '') + UI_ICONS.chevronRight + '</span>' : '';
    const base = { href: threadHash(t.key) + (addr ? '/~' + addr : ''), key: t.key, vi, addr, fold: canFold ? place.ord : null };
    if (turn.role === 'assistant') {
      const p = turn.pairId ? pairOf(turn.pairId) : null;
      const failed = p && (!p.response || p.response.status >= 400);
      const ci = p ? p._ci || (p._ci = extractCallInfo(p)) : null;
      let errs = 0;
      for (const b of turn.blocks || []) if (b && b.type === 'tool_use' && b.id && a.results[b.id] && a.results[b.id].is_error) errs++;
      // A step that paid for its prefix again is the one cache fact worth a
      // mark; a healthy hit is not news.
      const cc = turn.usage && p ? summarizeCache(turn.usage, p.request.body, isNewestModelPair(p) ? pairEndMs(p) : null) : null;
      const state = failed ? '<span class="os err">failed</span>' : errs ? '<span class="os err">' + (errs > 1 ? errs + ' errors' : 'error') + '</span>'
        : cc && cc.c !== 'ok' && place.step > 1 ? '<span class="os warn">' + (cc.kind === 'hit' ? 'weak cache' : 'cold cache') + '</span>' : '';
      let raw = '';
      for (const b of turn.blocks || []) if (b && b.type === 'text' && b.text) { raw = String(b.text); break; }
      const gap = convoTime && convoTime.byPair ? convoTime.byPair[turn.pairId] || {} : {};
      const tip = (raw.length > 60 ? clip(raw, 600) + '\n---\n' : '') +
        addr + ' \u00b7 ' + (place.kind === 'final' ? 'final answer' : 'step ' + place.step + ' of ' + (L ? L.steps : place.step)) + '\n' +
        (p ? stepTip(turn, p, gap).split('\n---')[0].split('\n').slice(1).join('\n') : 'unattributed: no captured request matches this reply') +
        (ci && ci.stopReason && place.kind === 'final' ? '\nstop: ' + ci.stopReason : '') +
        (errs ? '\n' + errs + ' tool call' + (errs === 1 ? '' : 's') + ' of this step returned an error' : '') +
        (cc ? '\ncache: ' + cc.title.replace(/^prompt cache: /, '') : '') +
        (p && p.request.body && p.request.body._cctrace_stub ? '\nrequest body folded; the request that kept the history holds it' : '');
      html += orow(Object.assign(base, {
        cls: (place.kind === 'final' ? 'orow-final' : 'orow-step') + (isHead ? ' orow-ask' : '') + (turn.pairId && turn.pairId === stepId ? ' picked' : ''),
        pair: turn.pairId, text: stepLabel(turn) || 'Thinking', state: state + foldCtl, tip }));
      if (!folded) html += agentRows(turn, vi);
      continue;
    }
    if (place.said) {
      html += orow(Object.assign(base, { cls: 'orow-said', text: escapeHtml(promptLine(place.said).slice(0, 160)), state: '<span class="os">you</span>',
        tip: clip(place.said, 600) + '\n---\nyou stepped in while turn ' + addrStr(place.ord) + ' ran' }));
      continue;
    }
    // A user-role message. The harness writes some of these itself. The ones
    // the model answers (a recap, a notification) are places and are named as
    // such; the rest are notes, and read in the conversation.
    if (place.kind !== 'ask' && !/^(recap|notification)$/.test(place.injected)) continue;
    const said = turnSnippet(turn.blocks) || firstUserText(turn.blocks);
    const kind = sumVisAt[vi] || continuationSummaryTurn(turn.blocks) ? 'recap' : place.injected || '';
    let line = said;
    if (!line && kind) {
      const tb = (turn.blocks || []).find(b => b && b.type === 'text' && b.text);
      line = tb ? String(tb.text).replace(/<\/?system-reminder>/g, '').trim() : '';
    }
    html += orow(Object.assign(base, {
      cls: (place.kind === 'ask' ? 'orow-ask' : 'orow-step') + (kind ? ' orow-harness' : ''),
      text: (kind ? '<span class="sys-tag">' + escapeHtml(kind) + '</span> ' : '') + escapeHtml(promptLine(line).slice(0, 160)),
      state: foldCtl,
      tip: clip(line, 600) + '\n---\n' + addr + ' \u00b7 ' + (kind ? 'written by the harness (' + kind + '), not typed by the human' : 'ask') +
        (a.ts[vi] ? '\n' + fmtDateTime(new Date(a.ts[vi] * 1000)) : '') +
        (L ? '\ncame to: ' + plural(L.steps, 'step') + (L.cost > 0 ? ', ' + fmtCost(L.cost) : '') : '') }));
  }
  // Marks whose position lands past the last turn still render, in order.
  return html + marksAt(vis.length);
}

// Spelled-out hover summary for a thread: what it is, when it ran,
// what it used, what went wrong.
function threadTitle(t) {
  const u = t.usage || {};
  const bits = [t.kind + (t.label ? ' \u00b7 ' + t.label : '')];
  if (t.firstAt) {
    bits.push(fmtDateTime(new Date(t.firstAt * 1000)) +
      (t.lastAt && t.lastAt !== t.firstAt ? ' \u2013 ' + fmtTime(new Date(t.lastAt * 1000)) : ''));
  }
  bits.push(u.requests + ' req \u00b7 in ' + fmtCompact(u.input || 0) + ' \u00b7 out ' + fmtCompact(u.output || 0) +
    (u.cacheRead ? ' \u00b7 cache \u2193' + fmtCompact(u.cacheRead) : ''));
  if (u.cost) bits.push('est. cost ' + fmtCost(u.cost));
  const mt = modelTitle(t);
  if (mt) bits.push('models:\n' + mt);
  else if (t.model) bits.push('model ' + shortModel(t.model));
  const et = errTitle(u);
  if (et) bits.push(et);
  return bits.join('\n');
}

function agentRow(t, stats) {
  const failed = stats && /error/.test(stats);
  return orow({ cls: 'orow-agent', href: threadHash(t.key), addr: UI_ICONS.gitBranch,
    text: escapeHtml(t.label || 'subagent'), state: failed ? '<span class="os err">' + escapeHtml(stats.split(' \u00b7 ').pop()) + '</span>' : '',
    tip: threadTitle(t) + '\n---\n> opens this subagent\u2019s thread' });
}
function threadRow(t, selected, depth, chats) {
  if (t.kind === 'agent' && !selected) return agentRow(t, agentThreadStats[(t.agentOf || {}).toolUseId]);
  const label = threadName(t, chats);
  const errs = ((t.usage || {}).wireErrors || 0) + ((t.usage || {}).truncated || 0);
  return orow({ cls: 'orow-thread' + (selected ? ' selected' : '') + (depth ? ' nested' : ''), href: threadHash(t.key),
    addr: t.kind === 'agent' ? UI_ICONS.gitBranch : '', text: escapeHtml(label || t.kind),
    state: errs ? '<span class="os err">' + errs + ' failed</span>' : '', tip: threadTitle(t) });
}

// Per-model breakdown for a thread's tooltip — one line per model when
// /model switched mid-thread, undefined for the single-model case.
function modelTitle(t) {
  const keys = Object.keys(t.models || {});
  if (keys.length < 2) return undefined;
  return keys.map(m => shortModel(m) + ': ' + t.models[m].requests + ' req \u00b7 out ' + fmtCompact(t.models[m].output) +
    (t.models[m].cost ? ' \u00b7 ' + fmtCost(t.models[m].cost) : '')).join('\n');
}

// Wire-level model config for a thread's hover: exact ids, the effort
// level(s) requested, 1m-context beta. Read from the thread's own
// pairs — facts the wire states, never inferred.
function threadWireFacts(t, model) {
  const effs = [];
  const seen = new Set();
  let ctx1m = false;
  const ids = t.pairIds || (t.turns || []).map(turn => turn.pairId).filter(Boolean);
  for (const id of new Set(ids)) {
    const p = pairOf(id);
    if (!p || !p.request) continue;
    const ci = p._ci || (p._ci = extractCallInfo(p));
    if (model && ci.model !== model) continue;
    const e = extractEffort(p.request.body);
    if (e && !seen.has(e.v)) { seen.add(e.v); effs.push(e.v); }
    if (!ctx1m && String((p.request.headers || {})['anthropic-beta'] || '').indexOf('context-1m') !== -1) ctx1m = true;
  }
  return { effs, ctx1m };
}

function effortHtml(value, title) {
  return value ? ' <span class="model-effort"' + (title ? ' title="' + escapeHtml(title) + '"' : '') + '>effort ' + escapeHtml(value) + '</span>' : '';
}

function pairEffortHtml(p) {
  const eff = p && extractEffort(p.request && p.request.body);
  return eff ? effortHtml(eff.v, eff.title) : '';
}

// Spelled-out breakdown for an error count — the aggregate chip stays
// compact, the tooltip says which kind of failure it was.
function errTitle(u) {
  const bits = [];
  if (u.wireErrors) bits.push(u.wireErrors + ' failed request' + (u.wireErrors === 1 ? '' : 's') + ' (no response, HTTP 4xx/5xx, or an in-stream error event)');
  if (u.truncated) bits.push(u.truncated + ' truncated stream' + (u.truncated === 1 ? '' : 's') + ' (upstream died mid-response)');
  if (u.toolErrors) bits.push(u.toolErrors + ' failed tool call' + (u.toolErrors === 1 ? '' : 's') + (u.toolUses ? ' of ' + u.toolUses : ''));
  return bits.join(' \u00b7 ');
}

function pctOf(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) + '%' : '';
}

// Session-fold state must survive live re-renders — keyed by sid, not
// positionally (sections can appear mid-run). Unset = default (newest
// session and the selection's session open, the rest collapsed).
const sessOpen = {};
// Outline turns folded via the ❯ gutter — keyed by thread key + loop
// ordinal so live re-renders (and thread switches back and forth)
// keep what the user collapsed.
const foldedTurns = {};
// A turn that fanned out to more than three subagents lists three and a
// count; expanding is per thread + turn and survives re-renders, like a
// folded turn (item 17).
const branchOpen = {};

// Was the stage up on the LAST render? Entering replay drops one at the
// top of a column the reader may have scrolled deep into (focusThreadsPane
// lands on the selected thread), so the first render with a stage lands on
// it. Every later render keeps the reader's scroll — the stage is a
// document region, not floating chrome.
let stageWasUp = false;

// One session's rows. A thread is one row; the selected one opens into its
// turns. Subagents hang off the step that spawned them, or under their
// parent when that parent is not the thread being read, so a reachable
// thread is never missing. Utility threads (title generation, probes) fold
// at the bottom.
function sessionRows(g, sel) {
  // Conversation start time, key as the tie-break: never wire push order,
  // which shuffles on merged runs and long subagents.
  const byStart = (a, b) => (a.firstAt || a.lastAt || 0) - (b.firstAt || b.lastAt || 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const byKey = {};
  for (const t of g) byKey[t.key] = t;
  const parentOf = (t) => t.kind !== 'utility' && t.agentOf && t.agentOf.thread !== t.key && byKey[t.agentOf.thread] ? t.agentOf.thread : null;
  const kids = {};
  for (const t of g) if (parentOf(t)) (kids[parentOf(t)] = kids[parentOf(t)] || []).push(t);
  const chats = g.filter(t => t.kind === 'chat');
  const done = new Set();
  const tree = (t, depth) => {
    if (done.has(t.key)) return '';
    done.add(t.key);
    const selected = t.key === sel.key;
    let out = '';
    // The only conversation of a session needs no row saying so.
    if (!(selected && chats.length === 1 && t.kind === 'chat')) out += threadRow(t, selected, depth, chats.length);
    if (selected) out += turnRows(t);
    for (const k of (kids[t.key] || []).sort(byStart)) {
      // Already on the page as a row under its spawning step.
      if (selected && out.indexOf('href="' + threadHash(k.key) + '"') !== -1) { done.add(k.key); continue; }
      out += tree(k, depth + 1);
    }
    return out;
  };
  let html = '';
  for (const t of g.filter(t => t.kind !== 'utility' && !parentOf(t)).sort(byStart)) html += tree(t, 0);
  // Malformed parent links and cycles must not hide reachable threads.
  for (const t of g) if (t.kind !== 'utility' && html.indexOf('href="' + threadHash(t.key) + '"') === -1) html += tree(t, 0);
  const utils = g.filter(t => t.kind === 'utility').sort(byStart);
  if (utils.length) {
    html += '<details class="outil"' + (utils.some(t => t.key === sel.key) ? ' open' : '') + '><summary>' + plural(utils.length, 'side request') +
      '</summary>' + utils.map(t => threadRow(t, t.key === sel.key, 0) + (t.key === sel.key ? turnRows(t) : '')).join('') + '</details>';
  }
  return html;
}

function renderThreadsPane(threads, sel) {
  const sids = [], bySid = {};
  for (const t of threads) {
    const sid = t.sessionId || '';
    if (!bySid[sid]) { bySid[sid] = []; sids.push(sid); }
    bySid[sid].push(t);
  }
  const lastAt = (g) => Math.max.apply(null, g.map(t => t.lastAt || t.firstAt || 0));
  // Newest activity first, sid as the tie-break, so two sessions never swap
  // places between live re-renders.
  sids.sort((a, b) => lastAt(bySid[b]) - lastAt(bySid[a]) || (a < b ? -1 : a > b ? 1 : 0));
  // While replaying, the stage sits above the outline: where the cursor is.
  let html = stageHtml();
  for (let i = 0; i < sids.length; i++) {
    const sid = sids[i], g = bySid[sid];
    let body = '';
    try { body = sessionRows(g, sel); } catch (e) { body = brokenItem('outline', sid, e); }
    if (sids.length === 1) { html += body; continue; }
    const hasSel = g.some(t => t.key === sel.key);
    const open = sid in sessOpen ? sessOpen[sid] : (i === 0 || hasSel);
    html += '<details class="osess' + (hasSel ? ' selected' : '') + '" data-sid="' + escapeHtml(sid) + '"' + (open ? ' open' : '') + '>' + sessHeader(sid, g) + body + '</details>';
  }
  const top = threadsEl.scrollTop; // live re-renders must not move the list
  threadsEl.innerHTML = html;
  threadsEl.scrollTop = replay.active && !stageWasUp ? 0 : top;
  stageWasUp = replay.active;
  tipDetachedGuard(); // the hovered row may have just been replaced
  for (const d of threadsEl.querySelectorAll('details.osess')) d.addEventListener('toggle', () => { sessOpen[d.dataset.sid] = d.open; });
  for (const a of threadsEl.querySelectorAll('.orow[data-key]')) {
    a.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      // The chevron on an ask is the fold; the rest of the row jumps.
      if (a.dataset.fold != null && e.target && e.target.closest && e.target.closest('.ofold')) {
        const k = a.dataset.key + '#' + a.dataset.fold;
        foldedTurns[k] = !foldedTurns[k];
        showSession(sessionSelKey);
        return;
      }
      jumpToTurn(a.dataset.key, +a.dataset.turn, a.dataset.pair);
      if (a.getAttribute('href').indexOf('/~') !== -1) history.replaceState(null, '', a.getAttribute('href'));
    });
  }
  for (const b of threadsEl.querySelectorAll('button[data-branch]')) {
    b.addEventListener('click', () => { branchOpen[b.dataset.branch] = true; showSession(sessionSelKey); });
  }
}

// An outline row: read that place, and select the step if it is one. With
// evidence open, the evidence follows.
function jumpToTurn(key, vi, pairId) {
  closeThreadDrawer();
  if (sessionSelKey !== key) {
    history.replaceState(null, '', threadHash(key));
    showSession(key);
  }
  if (pairId) {
    if (detailId) openDetail(pairId); else selectStep(pairId);
  }
  convoToTurn(vi);
}

// Reverse of the spawn fold's "open thread →": from a subagent back to
// the exact turn in its parent that dispatched it. Falls back to the
// parent's head when the spawn tool_use isn't in the reconstruction
// (a cross-run merge can lose the dispatching request).
window.jumpToParent = function (ev, el) {
  ev.preventDefault();
  ev.stopPropagation();
  const key = el.dataset.key || '';
  const tuid = el.dataset.tuid || '';
  const parent = getThreads().find(t => t.key === key);
  if (!parent) return false;
  let vi = -1;
  if (tuid) {
    const vis = (parent.turns || []).filter(x => !x.toolResultsOnly);
    for (let i = 0; i < vis.length && vi < 0; i++) {
      for (const b of (vis[i].blocks || [])) {
        if (b && (b.type === 'tool_use' || b.type === 'server_tool_use') && b.id === tuid) { vi = i; break; }
      }
    }
  }
  if (vi >= 0) jumpToTurn(key, vi);
  else { history.replaceState(null, '', threadHash(key)); showSession(key); }
  return false;
};

// Spelled-out hover summary for a session section: full id, when it
// ran, and totals across its threads.
function sessTitle(sid, g) {
  let t0 = Infinity, t1 = 0, req = 0, inTok = 0, outTok = 0, cost = 0, turns = 0;
  const errs = { wireErrors: 0, truncated: 0, toolErrors: 0, toolUses: 0 };
  const models = {};
  for (const t of g) {
    if (t.firstAt) t0 = Math.min(t0, t.firstAt);
    t1 = Math.max(t1, t.lastAt || t.firstAt || 0);
    const u = t.usage || {};
    req += u.requests || 0;
    inTok += u.input || 0;
    outTok += u.output || 0;
    cost += u.cost || 0;
    errs.wireErrors += u.wireErrors || 0;
    errs.truncated += u.truncated || 0;
    errs.toolErrors += u.toolErrors || 0;
    errs.toolUses += u.toolUses || 0;
    if (t.kind !== 'utility') turns += loopCountOf(t);
    for (const m in (t.models || {})) models[m] = 1;
  }
  const bits = ['session ' + (sid || '(no id on the wire)')];
  if (t0 !== Infinity) {
    bits.push(fmtDateTime(new Date(t0 * 1000)) + (t1 && t1 !== t0 ? ' \u2013 ' + fmtTime(new Date(t1 * 1000)) : ''));
  }
  bits.push(g.length + ' thread' + (g.length === 1 ? '' : 's') + ' \u00b7 ' + turns + ' turns \u00b7 ' + req + ' req');
  bits.push('in ' + fmtCompact(inTok) + ' \u00b7 out ' + fmtCompact(outTok) + (cost ? ' \u00b7 est. ' + fmtCost(cost) : ''));
  const mk = Object.keys(models);
  if (mk.length) bits.push('models: ' + mk.map(shortModel).join(', '));
  const et = errTitle(errs);
  if (et) bits.push(et);
  return bits.join('\n');
}

// A session among several: when it was, and what it opened with.
function sessHeader(sid, g) {
  let t0 = Infinity, errs = 0;
  for (const t of g) {
    if (t.firstAt) t0 = Math.min(t0, t.firstAt);
    errs += ((t.usage || {}).wireErrors || 0) + ((t.usage || {}).truncated || 0);
  }
  const main = g.find(t => t.kind === 'chat');
  const first = main ? threadAddr(main).loops.find(L => L.text && !L.injected) : null;
  return '<summary class="osess-h" data-tip="' + escapeHtml(sessTitle(sid, g)) + '">' +
    '<span class="osess-t">' + escapeHtml(first ? promptLine(first.text) : 'Session') + '</span>' +
    (errs ? '<span class="os err">' + errs + ' failed</span>' : '') +
    '<span class="os mono" data-mask="sid"' + (sid ? ' data-sid="' + escapeHtml(sid) + '" onclick="copySessSid(event, this)" title="Copy the session id"' : '') + '>' + (sid ? escapeHtml(sid.slice(0, 8)) : 'no id') + '</span>' +
    '<span class="os">' + (t0 === Infinity ? '' : fmtDateTime(new Date(t0 * 1000)).slice(5, 16)) + '</span></summary>';
}
