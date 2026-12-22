// Quiet stroke glyphs for the sessions layer (currentColor, no fills):
// a prompt-in-a-frame for the session, a branch for a model run.
const ICON_SESSION = UI_ICONS.messagesSquare;
// branch-off-a-rail shape: matches the session rail's own vocabulary
// (one line, one arm, one node) — used on subagent spawn folds.
const ICON_EPOCH = UI_ICONS.gitBranch;
// Notable-event glyphs for conversation folds: a bolt for skills, a
// plug for MCP; subagent spawns reuse the branch (they ARE a thread).
const ICON_SKILL = '<svg class="sico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M9 1.5L3.5 9H7l-1 5.5L11.5 7H8z"/></svg>';
const ICON_MCP = '<svg class="sico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5.5 1.5v3.5M10.5 1.5v3.5M3.5 5h9v2.5a4.5 4.5 0 01-9 0zM8 12v2.5"/></svg>';
// Lucide "brain" — Claude Code's persistent memory (item 14). Inlined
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

function threadMeta(t, nested) {
  const u = t.usage;
  const errs = (u.wireErrors || 0) + (u.toolErrors || 0) + (u.truncated || 0);
  // A subagent card that ISN'T nested under its parent (the parent
  // lives in another session section) still names the way home.
  const parent = !nested && t.agentOf
    ? ' \u00b7 <a class="tparent" href="' + threadHash(t.agentOf.thread) + '"' +
      ' data-key="' + escapeHtml(t.agentOf.thread) + '" data-tuid="' + escapeHtml(t.agentOf.toolUseId || '') + '"' +
      ' onclick="return jumpToParent(event, this)"' +
      ' data-tip="dispatched by a thread in another session\n---\n> click to open the parent at its spawn turn">\u21b0 parent</a>'
    : '';
  const meta = u.requests + ' req \u00b7 in ' + fmtCompact(u.input) + ' \u00b7 out ' + fmtCompact(u.output) +
    (u.cacheRead ? ' \u00b7 cache ' + fmtCompact(u.cacheRead) : '') +
    (u.cost ? ' \u00b7 ' + escapeHtml(fmtCost(u.cost)) : '') +
    (errs ? ' \u00b7 <span class="err" title="' + escapeHtml(errTitle(u)) + '">' + errs + ' err</span>' : '') +
    (u.rewound ? ' \u00b7 <span title="exchanges that left the conversation history (/rewind, an edited message, or an ephemeral injected exchange) \u2014 the wire pairs are kept">' + u.rewound + ' superseded</span>' : '') +
    parent;
  return '<div class="thread-meta">' + meta + '</div>';
}

// One epoch section head: branch icon + T<n> ordinal + model + turn
// count. Click = jump to where that model takes over.
function epochHead(t, e, i) {
  const pad = (x) => (x < 10 ? '0' + x : '' + x);
  // Per-epoch rollup for the hover: what this model run produced.
  const vis = [];
  for (const turn of t.turns) if (!turn.toolResultsOnly) vis.push(turn);
  // Turn count in working-loop units (loopTurns): the loops whose head
  // starts inside this epoch's range — matches the outline's ordinals.
  const loops = loopTurns(vis);
  const ords = [];
  for (let li = 0; li < loops.length; li++) {
    const start = loops[li].head != null ? loops[li].head : (loops[li].members.length ? loops[li].members[0] : 0);
    if (start >= e.from && start <= e.to) ords.push(li);
  }
  const n = ords.length;
  let out = 0, cost = 0, t0 = 0, t1 = 0;
  for (let vi = e.from; vi <= e.to && vi < vis.length; vi++) {
    const u = vis[vi].usage;
    if (!u) continue;
    out += u.output || 0;
    const c = pairCost(u);
    if (c) cost += c.total;
    const p = vis[vi].pairId ? pairOf(vis[vi].pairId) : null;
    if (p) { if (!t0) t0 = p.request.timestamp; t1 = p.request.timestamp; }
  }
  const tip = 'T' + i + ' \u00b7 ' + (shortModel(e.model) || 'unknown model') + ' run\n' +
    (n ? 'turns ' + pad(ords[0] + 1) + '\u2013' + pad(ords[n - 1] + 1) + ' (' + n + ' turn' + (n === 1 ? '' : 's') + ')'
       : 'takes over mid-turn') +
    (t0 ? '\n' + fmtDateTime(new Date(t0 * 1000)) + (t1 && t1 !== t0 ? ' \u2013 ' + fmtTime(new Date(t1 * 1000)) : '') : '') +
    '\nout ' + fmtCompact(out) + (cost ? ' \u00b7 est. ' + fmtCost(cost) : '') +
    (i > 0 ? '\nopened by a /model switch \u2014 same conversation, different model' : '') +
    '\n\nclick to jump to where this run starts';
  return '<a class="tepoch" href="' + threadHash(t.key) + '" data-key="' + escapeHtml(t.key) + '" data-turn="' + e.from + '"' +
    ' data-tip="' + escapeHtml(tip) + '">' +
    '<span class="tctx tctx-none"></span>' +
    '<span class="rgut"><span class="enode"></span></span>' +
    '<span class="tepoch-ord">T' + i + '</span>' +
    '<span class="tepoch-model">' + escapeHtml(shortModel(e.model) || '?') + effortHtml(threadWireFacts({ turns: vis.slice(e.from, e.to + 1) }, e.model).effs.join(' / ')) + '</span>' +
    '<span class="tepoch-turns">' + (n ? n + ' turn' + (n === 1 ? '' : 's') : 'mid-turn') + '</span></a>';
}

// Model epochs as visible rows under a conversation: t0/t1/t2 mark each
// /model switch (session-tab design — epochs are sub-structure INSIDE
// the chat, never new threads; identity stays the conversation). Only
// multi-epoch threads render rows; the single-model case pays nothing.
function epochRows(t) {
  const eps = t.epochs || [];
  if (eps.length < 2) return '';
  let rows = '';
  for (let i = 0; i < eps.length; i++) rows += epochHead(t, eps[i], i);
  return '<div class="thread-turns">' + rows + '</div>';
}

// An assistant turn with no text block is a pure tool-call turn — the
// agent acted without narrating. Name what it did instead of a dead
// "tools\u2026": same vocabulary as the convo folds (Task/skill/mcp/plain
// tool name), deduped, capped. The rail should narrate the agent's
// actions, which is cctrace's whole job.
// Returns HTML (caller must NOT re-escape): ToolName(args) items, the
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
    items.push('<span class="' + ncls + '">' + escapeHtml(name) + '</span>' + (args ? '(' + escapeHtml(args) + ')' : ''));
  }
  if (!items.length) return '';
  return items.slice(0, 3).join(', ') + (items.length > 3 ? ', +' + (items.length - 3) : '');
}

// The SELECTED conversation's outline (session-tab 2026-07-20): epoch
// section heads with their turns nested under —
//     t0 fable-5
//       turn00  <the prompt>
//       turn01  out 28 · 3.7s
//     t1 opus-4.8
//       turn02  ...
// — so the pane reads top-to-bottom like the transcript. Turn rows jump
// to the turn in the convo pane (wire detail is one click further, on
// the turn's wire link). Wire pairs that produced no visible turn stay
// out UNLESS they carry a story (rewound tip, failed request) — those
// append as wire rows, because captured data never silently disappears.
function epochTurnList(t) {
  const vis = [];
  // superseded exchanges (t.rewound: prefix-divergent pairs) belong AT
  // their timeline position, greyed with the ordinal they occupied —
  // strictly session order, never a trailing appendix. visAt maps the
  // full-turn divergence index to the visible ordinal.
  const supAt = {};
  const compAt = {};
  const errAt = {};
  // The turn AT a rewrite-mode boundary is the injected continuation
  // summary — same position-first rule the convo tag uses, so the
  // outline's recap head and the convo's sum-tag can never disagree.
  const sumVisAt = {};
  {
    let vi2 = 0;
    const fullToVis = [];
    for (const turn of t.turns) { fullToVis.push(vi2); if (!turn.toolResultsOnly) { vis.push(turn); vi2++; } }
    fullToVis.push(vi2);
    for (const r of (t.rewound || [])) {
      const at = Math.min(Math.max(0, r.at), fullToVis.length - 1);
      (supAt[fullToVis[at]] = supAt[fullToVis[at]] || []).push(r.pairId);
    }
    for (const c of (t.compactions || [])) {
      const at = Math.min(Math.max(0, c.at), fullToVis.length - 1);
      (compAt[fullToVis[at]] = compAt[fullToVis[at]] || []).push(c);
      if (c.mode === 'rewrite') sumVisAt[fullToVis[at]] = 1;
    }
    // Failed requests (t.failed: no response / HTTP error) collapse into
    // one run per timeline position — a 429 retry storm is one row
    // ("21 failed · 429"), ordered where it happened, not 21 rows
    // dumped at the tail.
    for (const e of (t.failed || [])) {
      const at = Math.min(Math.max(0, e.at), fullToVis.length - 1);
      (errAt[fullToVis[at]] = errAt[fullToVis[at]] || []).push(e);
    }
  }
  const eps = (t.epochs && t.epochs.length) ? t.epochs : [{ model: t.model, from: 0, to: vis.length - 1 }];
  const multi = eps.length > 1;
  const supRow = (pid, vi) => {
    const p = pairOf(pid);
    if (!p) return '';
    const b = p.request.body || {};
    const hist = Array.isArray(b.messages) ? b.messages : [];
    let prompt = '';
    for (let i = hist.length - 1; i >= 0 && !prompt; i--) {
      if (hist[i] && hist[i].role === 'user') prompt = turnSnippet(normalizeTurns([hist[i]])[0].blocks);
    }
    const near = linfo[Math.min(vi, vis.length - 1)];
    const ord = near && near.ord != null ? ordFmt(near.ord) : '?';
    const tip = (prompt ? prompt.slice(0, 400) + (prompt.length > 400 ? '\u2026' : '') + '\n\n' : '') +
      'turn ' + ord + ' \u00b7 superseded exchange\n' + fmtDateTime(new Date(p.request.timestamp * 1000)) +
      '\n\nthis exchange left the conversation history \u2014 /rewind, an edited message, or an ephemeral injected exchange (recap, notices). The wire pair is kept.\nclick to open the wire pair';
    return '<a class="tturn tturn-sup" href="#/p/' + encodeURIComponent(pid) + '" data-tip="' + escapeHtml(tip) + '">' +
      trajNone +
      '<span class="rgut"><span class="cdot"></span></span>' +
      '<span class="tturn-ord">' + ord + '</span>' +
      '<span class="tturn-text">' + (prompt ? escapeHtml(prompt.slice(0, 120)) : 'superseded exchange') + '</span>' +
      '<span class="treq-mark">superseded</span></a>';
  };
  // The compact boundary: the request body sent to the API changed
  // completely at this point — everything above lives on only in the
  // summary/folded form. Break mark on the rail, wire pair linked;
  // the hover spells out the context collapse in turns AND tokens.
  const compRow = (c) => {
    const p = pairOf(c.pairId);
    const info = p ? extractCallInfo(p) : null;
    const postTok = info ? (info.input || 0) + (info.cacheRead || 0) + (info.cacheWrite || 0) : 0;
    let preTok = 0;
    const pt = p ? p.request.timestamp : Infinity;
    for (const pid of t.pairIds) {
      const pp = pairOf(pid);
      if (!pp || pp.request.timestamp >= pt) continue;
      const u = extractCallInfo(pp);
      const tot = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
      if (tot > preTok) preTok = tot;
    }
    // A rewind is the same axis-break grammar with the honest word:
    // history was TRUNCATED back to an earlier point (/rewind or an
    // edited message) and regrew on a new branch — nothing above the
    // line was summarized, it just left the conversation history.
    const rw = c.mode === 'rewind';
    const tip = (rw ? 'rewound \u00b7 history stepped back' : 'compacted \u00b7 context rewritten') +
      (p ? '\n' + fmtDateTime(new Date(p.request.timestamp * 1000)) : '') +
      '\nthe request body sent to the API changed completely: ' + c.fromTurns + ' \u2192 ' + c.toTurns + ' turns' +
      (preTok && postTok ? '\ncontext \u2248' + fmtCompact(preTok) + ' \u2192 \u2248' + fmtCompact(postTok) + ' tok' : '') +
      '\n' + (rw
        ? '/rewind or an edited message \u2014 the conversation resumed from an earlier point on a new branch'
        : c.mode === 'rewrite'
        ? 'full rewrite \u2014 history replaced by a continuation summary'
        : 'fold \u2014 older turns rewritten/folded, recent tail kept verbatim') +
      '\n\n' + (rw
        ? 'the turns above this line left the conversation history; their wire pairs are kept\nclick to open the first post-rewind wire request'
        : 'everything above this line survives only in the summary/folded form\nclick to open the first post-compact wire request');
    return '<a class="tcompact" href="#/p/' + encodeURIComponent(c.pairId) + '" data-tip="' + escapeHtml(tip) + '">' +
      trajNone +
      '<span class="rgut"><span class="cnode"></span></span>' +
      '<span class="tcompact-label">' + (rw ? 'rewound' : 'compacted') + '</span>' +
      '<span class="tcompact-note">' + c.fromTurns + ' \u2192 ' + c.toTurns + ' turns</span></a>';
  };
  // A run of failed requests at one timeline position: one collapsed
  // row ("21 failed requests · 429"), ordered where the storm
  // happened. The wire pairs are one click away; the retry that finally
  // landed renders as the normal turn right below.
  const errRow = (list) => {
    const n = list.length;
    const stat = {};
    let etype = '';
    let etypeOk = true;
    const times = [];
    for (const e of list) {
      stat[e.status ? String(e.status) : 'no response'] = 1;
      const p = pairOf(e.pairId);
      if (!p) continue;
      times.push(p.request.timestamp);
      const ty = (p.response && p.response.body && p.response.body.error && p.response.body.error.type) || '';
      if (ty && !etype) etype = ty;
      else if (ty && ty !== etype) etypeOk = false;
    }
    if (!etypeOk) etype = '';
    const stats = Object.keys(stat).join('/');
    const label = (n > 1 ? n + ' failed requests' : 'failed request') + ' \u00b7 ' + stats + (etype ? ' ' + etype : '');
    const span = times.length ? fmtTime(new Date(times[0] * 1000)) + (times.length > 1 ? ' \u2192 ' + fmtTime(new Date(times[times.length - 1] * 1000)) : '') : '';
    const tip = label + (span ? '\n' + span : '') +
      '\nno reply from these requests entered the conversation \u2014 retries at the same history position' +
      '\nclick to open the first failed wire pair';
    return '<a class="tturn terr-run" href="#/p/' + encodeURIComponent(list[0].pairId) + '" data-tip="' + escapeHtml(tip) + '">' +
      trajNone +
      '<span class="rgut"><span class="cdot cdot-err"></span></span>' +
      '<span class="tturn-ord">wire</span>' +
      '<span class="tturn-text">' + escapeHtml(label) + '</span>' +
      '<span class="treq-mark err">err</span></a>';
  };
  // A subagent spawned by this turn attaches HERE, as a branch off the
  // rail — an arm out of the spine into an INDENTED sub-column with its
  // own line, the way a git graph draws a branch. Label + outcome
  // inline, the thread one click away (its detached card disappears
  // while this thread is the selected one). Past three spawns on one
  // turn the sub-column collapses behind a count: a fan-out of twenty
  // must not bury the turn that ordered it.
  const BRANCH_SHOWN = 3;
  const branchRows = (turn, vi) => {
    const rows = [];
    for (const b of turn.blocks || []) {
      if (!b || b.type !== 'tool_use' || !SPAWN_TOOLS[b.name] || !b.id) continue;
      for (const m of agentThreadMeta[b.id] || []) rows.push('<a class="tbranch" href="' + threadHash(m.t.key) + '"' +
        ' data-tip="' + escapeHtml(threadTitle(m.t) + '\n---\n> click to open this subagent thread') + '">' +
        '<span class="rgut rgut-br"></span>' +
        '<span class="tbranch-label">' + escapeHtml(m.t.label || 'subagent') + '</span>' +
        (m.t.model ? '<span class="tbranch-model">' + escapeHtml(shortModel(m.t.model)) + effortHtml(threadWireFacts(m.t, m.t.model).effs.join(' / ')) + '</span>' : '') +
        '<span class="tbranch-stat">' + escapeHtml(m.stats || '') + '</span></a>');
    }
    if (!rows.length) return '';
    const key = t.key + '#b' + vi;
    const open = rows.length <= BRANCH_SHOWN || !!branchOpen[key];
    const shown = open ? rows : rows.slice(0, BRANCH_SHOWN);
    const more = open ? '' :
      '<button class="tbranch tbranch-more" data-branch="' + escapeHtml(key) + '"' +
      ' data-tip="' + escapeHtml((rows.length - BRANCH_SHOWN) + ' more subagents this turn spawned\n---\n> click to list them') + '">' +
      '<span class="rgut rgut-br"></span>' +
      '<span class="tbranch-label">\u22ef +' + (rows.length - BRANCH_SHOWN) + ' more</span></button>';
    return '<div class="tbranches">' + shown.join('') + more + '</div>';
  };
  // Working-loop grouping (loopTurns): the outline's TURN is the human
  // unit — user request, agent work nested under it, final response —
  // not one wire message. Ordinals number loops; member rows indent.
  const loops = loopTurns(vis);
  const linfo = {};
  const loopSize = {};  // member rows a folded head hides
  const loopSteps = {}; // steps (wire requests) per loop, for "of N"
  // Harness notes fold to one line in the conversation (item 10) and are
  // GONE from the rail: a row per "Only you see that command's output"
  // buried the agent's actual work. The step they followed wears a tiny
  // dot instead, so the rail never hides that they happened.
  const isSpoken = (v) => { const r = vis[v] && vis[v].role; return r === 'user' || r === 'assistant'; };
  const sysAfter = {};
  {
    let last = -1;
    for (let i = 0; i < vis.length; i++) {
      if (isSpoken(i)) { last = i; continue; }
      if (last >= 0) sysAfter[last] = (sysAfter[last] || 0) + 1;
    }
  }
  for (let li = 0; li < loops.length; li++) {
    const L = loops[li];
    loopSize[li] = L.members.filter(isSpoken).length;
    loopSteps[li] = L.stepCount || 0;
    if (L.head != null) linfo[L.head] = { ord: li, kind: 'head', injected: L.headInjected || '' };
    for (let mi = 0; mi < L.members.length; mi++) {
      const v = L.members[mi];
      linfo[v] = {
        ord: li,
        kind: v === L.final ? 'final' : 'mid',
        injected: L.injected[v] || '',
        // step = this assistant message's 1-based position in the
        // loop's agentic cycle (one step = one wire request)
        step: (L.steps && L.steps[v]) || 0,
        // a headless loop (thread cut mid-history) shows its ordinal on
        // its first row so the numbering never skips silently
        lead: L.head == null && mi === 0,
      };
    }
  }
  // Per-step outcomes need the tool results that answered each step's
  // tool calls — they live in the (hidden) result-only turns.
  const toolRes = buildToolResultIndex(t.turns);
  // ---- the trajectory gutter ----
  // dsh's Trajectory tab reads the agent's path as a shape; the rail is
  // already that path in cctrace, it just carried no magnitude. One
  // track per step: width = how full the window was, split into the
  // prefix READ FROM CACHE (green) and what was billed fresh (amber).
  // Stacked down the rail it IS the trajectory — context climbs, a
  // ✂ row drops it, the step after a boundary is all-amber (cold),
  // then green again. Every number is provider-reported; nothing here
  // is estimated.
  // Denominator: the model's context window when models.dev knows it,
  // else this thread's own peak — named in each hover, so the bar never
  // implies a figure the wire didn't state.
  const trajPeak = ctxThreadStat(t).peak;
  let trajWin = ctxWindowOf(t);
  // A prompt larger than the resolved window proves the window wrong
  // (same guard as the context view) — fall back to the peak.
  if (trajWin && trajPeak > trajWin) trajWin = 0;
  const trajDen = trajWin || trajPeak;
  const trajNone = '<span class="tctx tctx-none"></span>';
  const trajBar = (u, failed) => {
    // Nothing to measure -> the invisible SPACER, never an empty
    // outlined track. A bordered pill with no fill is a bar claiming a
    // measurement it does not have (TASTE 2026-07-28: what does this
    // surface CLAIM vs what does it KNOW), and on a real trace 36 of
    // 141 tracks were exactly that. The spacer still holds the column,
    // so the rail's rhythm does not break — which is the whole reason
    // the class exists.
    if (!trajDen || failed || !u) return trajNone;
    const tot = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    if (!tot) return trajNone;
    const w = Math.max(3, Math.min(100, (tot / trajDen) * 100));
    const c = Math.round(((u.cacheRead || 0) / tot) * 100);
    return '<span class="tctx"><span class="tctx-b" style="width:' + w.toFixed(1) + '%">' +
      (c > 0 ? '<span class="tctx-c" style="width:' + c + '%"></span>' : '') +
      (c < 100 ? '<span class="tctx-f" style="width:' + (100 - c) + '%"></span>' : '') +
      '</span></span>';
  };
  const trajLine = (u) => {
    const tot = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    if (!tot) return '';
    return 'context ' + fmtCompact(tot) +
      (trajDen ? ' · ' + Math.round((tot / trajDen) * 100) + '% of ' +
        (trajWin ? 'a ' + fmtCompact(trajWin) + ' window' : 'this thread’s peak') : '');
  };
  // Wall-clock per visible turn for the row hovers — user heads inherit
  // the time of the request that carried them (turnTimes).
  const vts = turnTimes(vis);
  const vtsLine = (vi) => vts[vi] ? '\n' + fmtDateTime(new Date(vts[vi] * 1000)) : '';
  // Ordinals render BARE and 1-based ("01") — the word "turn" repeated
  // down the rail is noise, and humans count exchanges from 1, so the
  // last label agrees with the "N turns" counts. Prose surfaces (hover,
  // convo role bar) spell "turn 01"; the number is the shared key.
  const ordFmt = (n) => { const v = n + 1; return v < 10 ? '0' + v : '' + v; };
  let html = '';
  for (let ei = 0; ei < eps.length; ei++) {
    const e = eps[ei];
    if (multi) html += epochHead(t, e, ei);
    for (let vi = e.from; vi <= e.to && vi < vis.length; vi++) {
      if (compAt[vi]) for (const c of compAt[vi]) html += compRow(c);
      if (supAt[vi]) for (const pid of supAt[vi]) html += supRow(pid, vi);
      if (errAt[vi]) html += errRow(errAt[vi]);
      const turn = vis[vi];
      if (!isSpoken(vi)) continue; // harness notes: the dot below says so
      const li = linfo[vi] || { ord: null, kind: 'mid' };
      // A folded loop (❯ gutter click) hides its member rows — the
      // head line stays with a "⋯ N" count; truth markers (compact/
      // superseded/failed rows) above never fold away.
      const folded = li.ord != null && foldedTurns[t.key + '#' + li.ord];
      if (folded && li.kind !== 'head' && !li.lead) continue;
      const ord = li.ord != null ? ordFmt(li.ord) : '?';
      // Steps carry a sub-ordinal in the same cell — a faint ".2" under
      // the head's "01" reads as 01.2, addressing each wire request
      // without repeating the turn number down the rail.
      const ordLabel = li.kind === 'head' || li.lead ? ord
        : li.kind === 'final' ? '\u21b3'
        : li.step ? '.' + li.step : '';
      const rowCls = (li.kind === 'head' || li.lead ? ' tturn-head' : '') +
        (li.kind === 'head' ? ' tturn-user'
        : ' tturn-sub' + (li.kind === 'mid' ? ' tturn-mid' : ' tturn-fin'));
      // The tooltip leads with the FULL text the row had to truncate;
      // a divider, then metrics, then faint click hints — hover answers
      // "what does the rest say" first, "what can I do" last.
      const foldHint = '> click \u276F to ' + (folded ? 'unfold' : 'fold') + ' this turn\u2019s work';
      let text = '';
      let dot = '';
      let tip = '';
      let errMark = '';
      let rowFailed = false; // a failed request: red node, dashed spine
      let traj = trajNone;   // the trajectory gutter; blank on non-wire rows
      if (turn.role === 'assistant') {
        let raw = '';
        for (const b of turn.blocks || []) {
          if (b && b.type === 'text' && b.text) { raw = String(b.text); break; }
        }
        text = raw ? escapeHtml(raw.slice(0, 120)) : '';
        if (!text) {
          const tl = turnToolLabel(turn); // pre-escaped HTML (.tname spans)
          text = '<span class="tturn-tools">' + (tl ? tl
            : (turn.blocks || []).some(b => b && b.type === 'thinking' && b.thinking) ? 'thinking\u2026'
            : '(no text)') + '</span>';
        }
        const u = turn.usage;
        const p = turn.pairId ? pairOf(turn.pairId) : null;
        // The dot leads the row — a status gutter. Assistant dots carry
        // the wire verdict: red = failed request, green = healthy cache
        // hit, amber = weak hit / cold / miss, neutral = no cache in
        // play or unattributed. The row shows the MESSAGE; every metric
        // (tokens, cost, ttft, duration, folded) lives in the hover —
        // inline numbers were fighting the text for the same pixels.
        const failed = p && (!p.response || p.response.status >= 400);
        rowFailed = !!failed;
        const cc = u && p ? summarizeCache(u, p.request.body, isNewestModelPair(p) ? pairEndMs(p) : null) : null;
        dot = '<span class="cdot' + (failed ? ' cdot-err' : cc ? (cc.c === 'ok' ? ' cdot-hit' : ' cdot-warn') : '') + '"></span>';
        // Step outcome: tool calls this step made whose folded results
        // came back is_error — a failed step is state, not chrome.
        let stepErrs = 0;
        for (const b of turn.blocks || []) {
          if (b && b.type === 'tool_use' && b.id && toolRes[b.id] && toolRes[b.id].is_error) stepErrs++;
        }
        if (stepErrs) errMark = '<span class="tturn-terr">tool err</span>';
        traj = trajBar(u, failed);
        const tbits = [];
        if (raw.length > 120) tbits.push(raw.slice(0, 600) + (raw.length > 600 ? '\u2026' : ''), '---');
        // The heading names the node in the tree: a step is one wire
        // request of the loop; the final response is its last step.
        tbits.push('turn ' + ord +
          (li.kind === 'final'
            ? ' \u00b7 final response' + (li.step > 1 ? ' \u00b7 step ' + li.step + ' of ' + (loopSteps[li.ord] || li.step) : '')
            : li.step ? ' \u00b7 step ' + li.step + ' of ' + (loopSteps[li.ord] || li.step) : ' \u00b7 agent work'));
        if (u && u.model) tbits.push('model: ' + shortModel(u.model));
        if (p) tbits.push('at: ' + fmtDateTime(new Date(p.request.timestamp * 1000)));
        if (u) {
          tbits.push('tokens: in ' + fmtCompact(u.input) + ' \u00b7 out ' + fmtCompact(u.output));
          const c = pairCost(u);
          if (c && c.total > 0) tbits.push('cost: ' + fmtCost(c.total));
        }
        if (p) {
          if (p.response && typeof p.response.firstTokenMs === 'number') tbits.push('ttft: ' + fmtMs(p.response.firstTokenMs));
          tbits.push('duration: ' + formatDuration(p.duration));
        }
        if (u && !failed) { const tj = trajLine(u); if (tj) tbits.push('context: ' + tj.replace(/^context /, '')); }
        // The final's stop is a wire fact, not an inference: end_turn is
        // a finished response; tool_use here means the loop was cut
        // mid-work and this "final" is just the last reply captured.
        if (li.kind === 'final' && p && !failed) {
          const ci = p._ci || (p._ci = extractCallInfo(p));
          if (ci && ci.stopReason) tbits.push(
            ci.stopReason === 'tool_use'
              ? 'stop: tool_use \u2014 the loop was cut mid-work; this is the last reply, not a finished response'
              : 'stop: ' + ci.stopReason);
        }
        if (stepErrs) tbits.push(stepErrs + ' tool call' + (stepErrs === 1 ? '' : 's') + ' this step returned an error');
        if (failed) tbits.push('request FAILED: no response or HTTP error \u2014 see the wire pair');
        if (cc) tbits.push(cc.title);
        if (cc && cc.expiresAt && Date.now() > cc.expiresAt) tbits.push('cache EXPIRED — resuming this session now re-writes the prefix at write price');
        if (p && p.request.body && p.request.body._cctrace_stub) tbits.push('request body folded by cctrace compact \u2014 the kept request holds the full history');
        if (!p) tbits.push('unattributed \u2014 no captured request matches this reply');
        tip = tbits.join('\n') + '\n---\n> click to jump to this turn' + (li.lead ? '\n' + foldHint : '');
      } else if (li.injected) {
        // A user-ROLE wire message the harness generated (recap, tool
        // load, automated notification) — it must never read as the
        // human speaking. Notifications still head their turn (they
        // start real agent work), but as a CLI-authored one. The SYS
        // tag is the one system-scope marker, shared with the convo.
        let s = turnSnippet(turn.blocks) || firstUserText(turn.blocks);
        if (!s) {
          // reminder-only messages snippet to "" (turnSnippet strips
          // <system-reminder>) — preview the reminder text itself
          const tb = (turn.blocks || []).find(b => b && b.type === 'text' && b.text);
          s = tb ? String(tb.text).replace(/<\/?system-reminder>/g, '').trim() : '';
        }
        text = '<span class="sys-tag">' + escapeHtml(li.injected) + '</span>' +
          '<span class="tturn-tools">' + escapeHtml(s.slice(0, 90)) + '</span>';
        dot = '<span class="cdot"></span>';
        tip = s.slice(0, 600) + (s.length > 600 ? '\u2026' : '') + '\n---\n' +
          'turn ' + ord + ' \u00b7 harness-injected prompt (' + li.injected + ')' + vtsLine(vi) + '\n' +
          'sent with role \u201cuser\u201d by the Claude Code CLI itself, not typed by the human' +
          '\n---\n> click to jump to this turn' + (li.kind === 'head' ? '\n' + foldHint : '');
      } else if (sumVisAt[vi] || continuationSummaryTurn(turn.blocks)) {
        // The auto recap: /compact (or a session resume) injected this
        // user-role summary as the model's entire memory of the
        // conversation above. It heads its turn — it does start real
        // agent work — but it is harness-authored, never the human's ❯.
        const s = turnSnippet(turn.blocks) || firstUserText(turn.blocks);
        text = '<span class="sys-tag">recap</span>' +
          '<span class="tturn-tools">' + escapeHtml(s.slice(0, 90)) + '</span>';
        dot = '<span class="cdot"></span>';
        tip = s.slice(0, 600) + (s.length > 600 ? '\u2026' : '') + '\n---\n' +
          'turn ' + ord + ' \u00b7 auto recap (continuation summary)' + vtsLine(vi) + '\n' +
          'injected by the harness as the model\u2019s entire memory of the conversation above \u2014 not typed by the human' +
          '\n---\n> click to jump to this turn' + (li.kind === 'head' ? '\n' + foldHint : '');
      } else {
        const s = turnSnippet(turn.blocks) || firstUserText(turn.blocks);
        text = escapeHtml(s.slice(0, 120));
        dot = '<span class="gut-user">\u276F</span>'; // the human's prompt
        tip = s.slice(0, 600) + (s.length > 600 ? '\u2026' : '') + '\n---\n' +
          'turn ' + ord + ' \u00b7 user prompt' + vtsLine(vi) + '\n---\n> click to jump to this turn\n' + foldHint;
      }
      const hidN = folded ? loopSize[li.ord] - (li.kind === 'head' ? 0 : 1) : 0;
      const foldN = hidN > 0 ? '<span class="tturn-fold-n" title="' + hidN + ' agent message' + (hidN === 1 ? '' : 's') + ' folded \u2014 click \u276F to unfold">\u22ef ' + hidN + '</span>' : '';
      // The gutter is the fold toggle on head rows — hovering the
      // symbol itself explains the symbol, not the whole row.
      const canFold = li.ord != null && (li.kind === 'head' || li.lead);
      const gutTip = canFold
        ? ' data-tip="' + escapeHtml('fold toggle\n' +
            (folded ? 'this turn\u2019s agent work is folded under the prompt line'
              : 'collapses this turn\u2019s agent work under the prompt line') +
            '\n---\n> click to ' + (folded ? 'unfold' : 'fold')) + '"'
        : '';
      const sysN = sysAfter[vi] || 0;
      const sysDot = sysN
        ? '<span class="tsys" data-tip="' + escapeHtml(sysN + ' harness note' + (sysN === 1 ? '' : 's') +
            ' followed this step\nthe CLI\u2019s own nudges \u2014 terminal caveat, token budget, output style' +
            '\n---\n> they read folded in the conversation') + '">\u00b7</span>'
        : '';
      html += '<a class="tturn' + rowCls + (rowFailed ? ' tturn-failed' : '') + '" href="' + threadHash(t.key) + '"' +
        ' data-key="' + escapeHtml(t.key) + '" data-turn="' + vi + '"' +
        (canFold ? ' data-fold="' + li.ord + '"' : '') +
        ' data-tip="' + escapeHtml(tip) + '">' +
        traj +
        '<span class="rgut"' + gutTip + '>' + dot + '</span>' +
        '<span class="tturn-ord' + (li.kind === 'mid' && li.step ? ' tturn-sord' : '') + '">' + ordLabel + '</span>' +
        '<span class="tturn-text">' + text + '</span>' + sysDot + errMark + foldN + '</a>';
      if (turn.role === 'assistant' && !folded) html += branchRows(turn, vi);
    }
  }
  // boundary rows / superseded exchanges / error runs whose position
  // lands past the last turn (clamped) render at the tail — still in
  // timeline order.
  const lastVi = vis.length;
  if (compAt[lastVi]) for (const c of compAt[lastVi]) html += compRow(c);
  if (supAt[lastVi]) for (const pid of supAt[lastVi]) html += supRow(pid, lastVi - 1 >= 0 ? lastVi - 1 : 0);
  if (errAt[lastVi]) html += errRow(errAt[lastVi]);
  return '<div class="thread-turns">' + html + '</div>';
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

function threadCard(t, selected, nested) {
  return '<div class="thread' + (selected ? ' selected' : '') + '">' +
    '<a class="thread-head" href="' + threadHash(t.key) + '" data-tip="' + escapeHtml(threadTitle(t)) + '">' +
      '<span class="tkind tkind-' + t.kind + '" title="' + escapeHtml(t.kind) + '">' + (t.kind === 'agent' ? UI_ICONS.gitBranch : t.kind === 'chat' ? UI_ICONS.messagesSquare : UI_ICONS.fileText) + '</span>' +
      '<span class="thread-label">' + escapeHtml(t.label) + '</span>' +
      modelChip(t) +
    '</a>' +
    (selected ? epochTurnList(t) : epochRows(t)) + threadMeta(t, nested) + '</div>';
}

// Per-model breakdown for a thread's tooltip — one line per model when
// /model switched mid-thread, undefined for the single-model case.
function modelTitle(t) {
  const keys = Object.keys(t.models || {});
  if (keys.length < 2) return undefined;
  return keys.map(m => shortModel(m) + ': ' + t.models[m].requests + ' req \u00b7 out ' + fmtCompact(t.models[m].output) +
    (t.models[m].cost ? ' \u00b7 ' + fmtCost(t.models[m].cost) : '')).join('\n');
}

// The model as an attribute chip, right-aligned on the thread card —
// never part of the thread's identity (a thread is a conversation; it
// can span models). "+N" marks mid-thread switches.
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

function modelChip(t) {
  if (!t.model) return '';
  const extra = Math.max(0, Object.keys(t.models || {}).length - 1);
  const mt = modelTitle(t);
  const ids = Object.keys(t.models || {});
  const wf = threadWireFacts(t, t.model);
  const tip = 'model ' + shortModel(t.model) + (extra ? ' (+' + extra + ' via /model)' : '') +
    (ids.length ? '\nexact: ' + ids.join(', ') : '') +
    (wf.effs.length ? '\neffort: ' + wf.effs.join(' / ') : '') +
    (wf.ctx1m ? '\ncontext: 1m (anthropic-beta context-1m)' : '') +
    '\nprimary = most output tokens, never last-used' +
    (mt ? '\n\n' + mt : '');
  return '<span class="tmodel" data-tip="' + escapeHtml(tip) + '">' +
    escapeHtml(shortModel(t.model)) + effortHtml(wf.effs.join(' / ')) + (extra ? ' +' + extra : '') + '</span>';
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

// Session rollup across all threads: one quiet line on top of the
// threads pane; error parts render only when nonzero (and in red).
function sessionSummary(threads, sessionCount) {
  const s = { requests: 0, wireErrors: 0, truncated: 0, toolErrors: 0, toolUses: 0 };
  for (const t of threads) {
    const u = t.usage || {};
    s.requests += u.requests || 0;
    s.wireErrors += u.wireErrors || 0;
    s.truncated += u.truncated || 0;
    s.toolErrors += u.toolErrors || 0;
    s.toolUses += u.toolUses || 0;
  }
  const bits = [threads.length + ' thread' + (threads.length === 1 ? '' : 's'), s.requests + ' req'];
  if (sessionCount > 1) bits.unshift(sessionCount + ' sessions');
  if (s.wireErrors) {
    const r = pctOf(s.wireErrors, s.requests);
    bits.push('<span class="err">' + s.wireErrors + ' req err' + (r ? ' (' + r + ')' : '') + '</span>');
  }
  if (s.truncated) bits.push('<span class="err">' + s.truncated + ' truncated</span>');
  if (s.toolErrors) {
    const r = pctOf(s.toolErrors, s.toolUses);
    bits.push('<span class="err">' + s.toolErrors + ' tool err' + (r ? ' (' + r + ')' : '') + '</span>');
  }
  return '<div class="threads-sum" title="' + escapeHtml(errTitle(s)) + '">' + bits.join(' \u00b7 ') + '</div>';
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

function renderThreadsPane(threads, sel) {
  const card = (t, nested) => {
    try { return threadCard(t, t.key === sel.key, nested); }
    catch (e) { return brokenItem('thread', t && t.key, e); }
  };
  // Deterministic card order: conversation start time, key as the
  // tie-break — never wire push order, which shuffles on merged
  // multi-run traces and long-running subagents.
  const byStart = (a, b) => (a.firstAt || a.lastAt || 0) - (b.firstAt || b.lastAt || 0) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const section = (list, face) => {
    // A subagent nests under the thread that dispatched it — ALWAYS,
    // so a card never jumps between "sibling" and "hidden" as the
    // selection moves (the outline's branch row marks the spawn's
    // timeline position; the nested card is the thread's home).
    // face = the absorbed chat whose card is the session header:
    // its subagents render as the section's first block.
    const byKey = {};
    for (const t of list) byKey[t.key] = 1;
    if (face) byKey[face.key] = 1;
    const isChild = (t) => t.kind !== 'utility' && t.agentOf &&
      t.agentOf.thread !== t.key && byKey[t.agentOf.thread];
    const kids = {};
    for (const t of list) if (isChild(t)) (kids[t.agentOf.thread] = kids[t.agentOf.thread] || []).push(t);
    const emitted = new Set();
    if (face) emitted.add(face.key);
    const tree = (t, nested) => {
      if (emitted.has(t.key)) return '';
      emitted.add(t.key);
      return card(t, nested) + kidBlock(t.key);
    };
    const kidBlock = (key) => {
      const ch = (kids[key] || []).sort(byStart);
      if (!ch.length) return '';
      let inner = '';
      for (const t of ch) inner += tree(t, true);
      return '<div class="tkids">' + inner + '</div>';
    };
    const tops = list.filter(t => t.kind !== 'utility' && !isChild(t)).sort(byStart);
    const utils = list.filter(t => t.kind === 'utility').sort(byStart);
    let out = face ? kidBlock(face.key) : '';
    for (const t of tops) out += tree(t, false);
    // Malformed parent links and cycles must not hide reachable threads.
    for (const t of list) if (t.kind !== 'utility') out += tree(t, false);
    if (utils.length) {
      let inner = '';
      for (const t of utils) inner += card(t);
      out += fold('utility \u00b7 ' + utils.length, 'probes, title generation, side queries', inner, 'box', utils.some(t => t.key === sel.key));
    }
    return out;
  };
  // The sessions layer: threads grouped by wire session id, newest
  // activity first. A single-session trace renders with ZERO new chrome
  // — exactly the flat pane (the common case pays nothing).
  const sids = [];
  const bySid = {};
  for (const t of threads) {
    const sid = t.sessionId || '';
    if (!bySid[sid]) { bySid[sid] = []; sids.push(sid); }
    bySid[sid].push(t);
  }
  // The stage sits ABOVE the rail while replaying: the strip is the time
  // navigation, the stage is where/what, the rail is still the outline.
  let html = stageHtml() + sessionSummary(threads, sids.length);
  {
    // EVERY trace renders the sessions layer — a single-session trace
    // is one open container (2026-07-20 round 5: the old flat mode
    // showed a redundant "[chat] N turns" card where the session
    // header says it better; the absorbed container IS the compact
    // view).
    const lastAt = (g) => Math.max.apply(null, g.map(t => t.lastAt || t.firstAt || 0));
    // Newest activity first, sid as the tie-break — ties must not let
    // two sessions swap places between live re-renders.
    sids.sort((a, b) => lastAt(bySid[b]) - lastAt(bySid[a]) || (a < b ? -1 : a > b ? 1 : 0));
    for (let i = 0; i < sids.length; i++) {
      const sid = sids[i];
      const g = bySid[sid];
      const hasSel = g.some(t => t.key === sel.key);
      const open = sid in sessOpen ? sessOpen[sid] : (i === 0 || hasSel);
      // A container with exactly one chat collapses into its parent
      // (session-tab design): the session header absorbs the chat card
      // — "session → chat" said the same thing twice, and /clear
      // rotates the sid, so one-chat sessions ARE the common case.
      // Epochs, the request list, and agent/utility threads hang
      // directly under the header; clicking the header selects the
      // chat (clicking again folds).
      const chats = g.filter(t => t.kind === 'chat');
      const face = chats.length === 1 ? chats[0] : null;
      const body = face
        ? (face.key === sel.key ? epochTurnList(face) : epochRows(face)) + section(g.filter(t => t !== face), face)
        : section(g);
      // Selection emphasis lives on the SESSION container — the active
      // conversation's home; the thread inside marks itself quietly.
      html += '<details class="sess' + (hasSel ? ' selected' : '') + '" data-sid="' + escapeHtml(sid) + '"' + (open ? ' open' : '') + '>' +
        '<summary' + (face ? ' data-goto="' + escapeHtml(face.key) + '"' : '') + ' data-tip="' + escapeHtml(sessTitle(sid, g)) + '">' +
        sessHeader(sid, g, face) + '</summary>' + body + '</details>';
    }
  }
  const top = threadsEl.scrollTop; // live re-renders must not move the list
  threadsEl.innerHTML = html;
  threadsEl.scrollTop = replay.active && !stageWasUp ? 0 : top;
  stageWasUp = replay.active;
  tipDetachedGuard(); // the hovered row may have just been replaced
  for (const d of threadsEl.querySelectorAll('details.sess')) {
    d.addEventListener('toggle', () => { sessOpen[d.dataset.sid] = d.open; });
    const sum = d.querySelector(':scope > summary');
    if (sum && sum.dataset.goto) sum.addEventListener('click', (e) => {
      // First click on an absorbed session selects its chat (and opens
      // the fold); once selected, clicks toggle the fold as usual.
      if (sum.dataset.goto !== sel.key) {
        e.preventDefault();
        sessOpen[d.dataset.sid] = true;
        location.hash = threadHash(sum.dataset.goto);
      }
    });
  }
  for (const a of threadsEl.querySelectorAll('a.tepoch[data-key], a.tturn[data-key]')) {
    a.addEventListener('click', (e) => {
      // The ❯ gutter on a turn head is the fold toggle; the rest of the
      // row jumps. One row, two targets — like a tree view.
      if (a.dataset.fold != null && e.target && e.target.closest && e.target.closest('.rgut')) {
        e.preventDefault();
        e.stopPropagation();
        const k = a.dataset.key + '#' + a.dataset.fold;
        foldedTurns[k] = !foldedTurns[k];
        showSession(sessionSelKey);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      jumpToTurn(a.dataset.key, +a.dataset.turn);
    });
  }
  for (const b of threadsEl.querySelectorAll('button[data-branch]')) {
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      branchOpen[b.dataset.branch] = true;
      showSession(sessionSelKey);
    });
  }
}

// Epoch/turn row click: select the thread (if needed) and scroll the
// convo pane to that visible turn. Scroll math is done against the
// pane's own scrollTop — scrollIntoView proved unreliable for targets
// deep in the pane (it consults offset parents this layout doesn't
// guarantee), which broke jumps beyond the first epoch.
function jumpToTurn(key, vis) {
  closeThreadDrawer();
  if (sessionSelKey !== key) {
    history.replaceState(null, '', threadHash(key));
    showSession(key);
  }
  const el = convoEl.querySelectorAll('.turn')[vis];
  if (el) {
    convoScrollTo(convoEl.scrollTop + el.getBoundingClientRect().top - convoEl.getBoundingClientRect().top - 8);
    tailPill.classList.remove('show');
  }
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
  return bits.join('\n') + (sid ? '\n---\n> click the id to copy it' : '');
}

// Session card header — same visual grammar as a thread card, one level
// up: identity on the left (short sid, click = copy full, plus the
// conversation size), quiet attributes right-aligned (time range,
// request count, errors). No "session" word — the box IS the session.
// face = the absorbed chat when the session holds exactly one: its
// model chip joins the header, since the header now IS the chat's card.
function sessHeader(sid, g, face) {
  let t0 = Infinity, t1 = 0, req = 0, errs = 0, turns = 0;
  for (const t of g) {
    if (t.firstAt) t0 = Math.min(t0, t.firstAt);
    t1 = Math.max(t1, t.lastAt || t.firstAt || 0);
    const u = t.usage || {};
    req += u.requests || 0;
    errs += (u.wireErrors || 0) + (u.toolErrors || 0) + (u.truncated || 0);
    if (t.kind !== 'utility') turns += loopCountOf(t);
  }
  // HH:MM only — seconds are noise at the session level; a
  // single-moment session shows one time, not a degenerate range.
  const hm = (ts) => fmtTime(new Date(ts * 1000)).slice(0, 5);
  const range = t0 === Infinity ? '' : (hm(t0) === hm(t1) ? hm(t0) : hm(t0) + '\u2013' + hm(t1));
  return ICON_SESSION + '<span class="klabel">session</span>' +
    '<span class="sess-sid" data-mask="sid"' +
    (sid ? ' data-sid="' + escapeHtml(sid) + '"' +
      ' onclick="copySessSid(event, this)"' : '') +
    '>' + (sid ? escapeHtml(sid.slice(0, 8)) : 'no session id') + '</span>' +
    '<span class="sess-turns">' + turns + ' turn' + (turns === 1 ? '' : 's') + '</span>' +
    (face ? modelChip(face) : '') +
    '<span class="sess-attrs">' + (range ? range + ' \u00b7 ' : '') + req + ' req' +
      (errs ? ' \u00b7 <span class="err">' + errs + ' err</span>' : '') + '</span>';
}
