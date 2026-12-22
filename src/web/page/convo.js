// Focus hierarchy: EVERY tool_use folds to one line — on real sessions
// the old "mutating tools render expanded" rule buried the conversation
// under Read/Bash output. What stays visually distinct (purple title,
// still folded) are the notable events: subagent spawns (with a jump
// link to the reconstructed thread), skill invocations, and MCP calls.
// Workflow spawns without a prompt: its subagents attach by the call's
// open window (session.ts), several to one call, as branch rows.
const SPAWN_TOOLS = { Task: 1, Agent: 1, TaskCreate: 1, Workflow: 1 };

// tool_use id -> subagent thread key / one-line stats, rebuilt on each
// session render (the stats line puts the spawned thread's outcome on
// the fold itself — what it cost is visible without opening anything).
let agentThreadIndex = {};
let agentThreadStats = {};
let agentThreadMeta = {};

function renderBlockS(b, results, md) {
  if (b && (b.type === 'tool_use' || b.type === 'server_tool_use')) {
    const name = b.name || '?';
    let title = name;
    let pv = toolPreview(name, b.input, wsRoot()) || snippet(b.input, 110);
    let cls = '';
    let extra = '';
    let icon = '';
    const inp = b.input || {};
    // Spawn shape only — task-tracking TaskCreate {subject} is a plain
    // tool fold, not a "subagent" title with no thread behind it.
    const mem = memoryOp(name, inp);
    if (mem) {
      // Claude Code writing to its own persistent notes is not a file
      // edit like any other — it is the agent remembering (item 14).
      title = memoryLabel(mem);
      pv = wsPath(inp.file_path || inp.path, wsRoot());
      cls = 'fold-mem';
      icon = ICON_MEMORY;
    } else if (SPAWN_TOOLS[name] && (inp.subagent_type || typeof inp.prompt === 'string')) {
      title = 'subagent';
      cls = 'fold-agent';
      icon = ICON_EPOCH;
      const dest = b.id && agentThreadIndex[b.id];
      const stat = b.id && agentThreadStats[b.id];
      if (stat) extra += '<span class="fold-stat">' + escapeHtml(stat) + '</span>';
      if (dest) {
        extra += '<a class="fold-link" href="' + threadHash(dest) + '"' +
          ' onclick="event.stopPropagation()" title="open the reconstructed subagent thread">open thread \u2192</a>';
      }
    } else if (name === 'Skill') {
      const i = b.input || {};
      title = 'skill' + (i.skill || i.command ? ' \u00b7 ' + (i.skill || i.command) : '');
      pv = typeof i.args === 'string' && i.args ? i.args : '';
      cls = 'fold-skill';
      icon = ICON_SKILL;
    } else if (name.lastIndexOf('mcp__', 0) === 0) {
      title = 'mcp \u00b7 ' + name.slice(5).split('__').join(' \u00b7 ');
      cls = 'fold-mcp';
      icon = ICON_MCP;
    } else {
      // Plain tool: ToolName(args) — colored name (.fold-tool title),
      // the preview parenthesized as its arguments.
      cls = 'fold-tool';
      if (pv) pv = '(' + pv + ')';
    }
    let body = '';
    const rich = b.name === 'ExitPlanMode' && b.input && typeof b.input.plan === 'string'
      ? '<div class="mdplan msg-md">' + renderMd(b.input.plan) + '</div>'
      : richToolBody(b.name, b.input);
    if (rich) {
      body = rich + '<details class="rawin"><summary>raw input</summary>' + preBlock(formatJson(b.input)) + '</details>';
    } else {
      body = preBlock(formatJson(b.input));
    }
    const res = results[b.id];
    if (res) {
      let rbody = '';
      if (typeof res.content === 'string') rbody = textOrHarness(res.content, false, false);
      else if (Array.isArray(res.content)) rbody = renderBlockRun(res.content, (c) => renderBlock(c));
      else rbody = preBlock(formatJson(res.content));
      body += '<div class="tool-res' + (res.is_error ? ' errline' : '') + '">' +
        '<div class="tool-res-label">result' + (res.is_error ? ' \u00b7 error' : '') + '</div>' + rbody + '</div>';
    } else {
      body += '<div class="block-note">no result captured</div>';
    }
    if (res && res.is_error) cls += ' errline';
    return fold(title, pv, body, cls, false, extra, icon);
  }
  return renderBlock(b, md);
}

function renderSessionTurn(turn, results, ord, isSummary, stepLbl, ts) {
  // A wire message whose role is neither user nor assistant is harness
  // scope by definition — Claude Code sends its nudges as role
  // "system". One folded line, no role bar: the step above it already
  // carries the ordinal and the clock (item 10).
  const harness = turn.role !== 'user' && turn.role !== 'assistant';
  let inner = '';
  if (harness) {
    let raw = '';
    for (const b of turn.blocks || []) {
      if (b && b.type === 'text' && typeof b.text === 'string') raw += (raw ? '\n\n' : '') + b.text;
    }
    if (raw) inner += sysFold(raw);
    for (const b of turn.blocks || []) {
      if (!b || b.type !== 'text') inner += renderBlockS(b, results, false);
    }
    return '<div class="turn turn-sys"' + (ts ? ' data-ts="' + (ts * 1000) + '"' : '') + '>' + inner + '</div>';
  }
  inner = renderBlockRun(turn.blocks, (b) => renderBlockS(b, results, turn.role === 'assistant'));
  let meta = '';
  if (turn.role === 'assistant' && turn.usage) {
    const u = turn.usage;
    const p = turn.pairId ? pairOf(turn.pairId) : null;
    const bits = [];
    // Every attributed reply names its model — with /model switches the
    // set is the story, and the epoch divider marks where it changes.
    if (u.model) bits.push(escapeHtml(shortModel(u.model)) + pairEffortHtml(p));
    bits.push('in ' + fmtCompact(u.input));
    bits.push('out ' + fmtCompact(u.output));
    if (u.cacheRead) bits.push('cache ' + fmtCompact(u.cacheRead));
    const c = pairCost(u);
    if (c && c.total > 0) bits.push(escapeHtml(fmtCost(c.total)));
    if (p) bits.push(formatDuration(p.duration));
    if (p && p.response && typeof p.response.firstTokenMs === 'number')
      bits.push('ttft ' + fmtMs(p.response.firstTokenMs));
    // The step's own tool / wait time (threadTimeSplit): the gap from
    // this reply's end to the working loop's next request.
    const tsp = convoTime && turn.pairId ? convoTime.byPair[turn.pairId] : null;
    if (tsp && tsp.tools) bits.push('tools ' + fmtSpan(tsp.tools));
    else if (tsp && tsp.waiting) bits.push('waiting ' + fmtSpan(tsp.waiting));
    meta = '<span class="turn-usage">' + bits.join(' \u00b7 ') + '</span>' +
      (turn.pairId ? '<a class="turn-wire" href="#/p/' + encodeURIComponent(turn.pairId) + '" title="open wire request">wire</a>' : '');
  } else if (turn.role === 'assistant' && !turn.pairId) {
    // Never silently blank (devlog 2026-07-17): an assistant turn we
    // could not tie to a wire request says so, quietly.
    meta = '<span class="turn-usage" title="no captured request matches this reply \u2014 history was repacked or the reply was edited before it entered history">unattributed</span>';
  }
  // The ordinal ties the turn to the outline in the threads pane —
  // "03" there is "turn 03" here, one shared 1-based numbering; an
  // intermediate step carries its step address ("01.3") the same way.
  const ordHtml = ord != null ? '<span class="turn-ord">turn ' + (ord + 1 < 10 ? '0' + (ord + 1) : ord + 1) + '</span>'
    : stepLbl ? '<span class="turn-ord turn-sord">' + stepLbl + '</span>' : '';
  // The continuation summary is not a normal prompt — it's the text
  // /compact injected as the model's entire memory of the conversation
  // above. Tag it so nobody reads it as something the user typed.
  let tag = '';
  // Position-first (isSummary: the turn AT a rewrite-mode compact
  // boundary IS the injected summary — no string coupling); the
  // preamble check stays as a fallback for packings where the
  // boundary wasn't computable (e.g. a post-compact spine). Via
  // turnSnippet, not firstUserText: the continuation message often
  // opens with a <local-command-caveat> wrapper only it skips.
  if (turn.role === 'user' && (isSummary || continuationSummaryTurn(turn.blocks))) {
    tag = '<span class="sum-tag" title="injected by /compact \u2014 this text replaced the full history in the model\u2019s context; it is not something the user typed">continuation summary</span>';
  } else if (turn.role === 'user') {
    // Same system scope as the continuation tag: harness-authored
    // user-role messages (recap, tool loads, notifications, reminder
    // nudges) carry a sys tag so they never read as the human speaking.
    const hk = harnessTurnKind(turn.blocks);
    if (hk) tag = '<span class="sum-tag" title="sent with role \u201cuser\u201d by the Claude Code CLI itself \u2014 not typed by the human">' + escapeHtml(hk) + '</span>';
  }
  // Wall-clock closes the role bar (24h, hover = full date) — a user
  // turn's time is inherited from the request that carried it. Static
  // text computed at render, never a ticking surface.
  const timeHtml = ts
    ? '<span class="turn-time' + (meta ? '' : ' tt-solo') + '" title="' + fmtDateTime(new Date(ts * 1000)) + '">' + fmtTime(new Date(ts * 1000)) + '</span>'
    : '';
  // data-ts (ms) is the trajectory bar's sync hook: the reading marker
  // reads the topmost visible turn's time, a bar click walks these to
  // find the turn at an instant (replay-stage.md rev 4).
  return '<div class="turn turn-' + escapeHtml(String(turn.role)) + '"' + (ts ? ' data-ts="' + (ts * 1000) + '"' : '') + '>' +
    '<div class="turn-role">' + ordHtml + escapeHtml(String(turn.role)) + tag + meta + timeHtml + '</div>' + inner + '</div>';
}

// ---- Live tail ----
// The conversation pane behaves like tail -f: opening a session live
// (including a page refresh) lands on the newest turn, re-renders stick
// to the bottom while you're there, and never yank the view while you're
// reading history — new activity surfaces as a pill instead. Snapshots
// open at the top: reviewing a finished session is reading, not tailing.
let convoKey = null;   // thread key currently rendered in the convo pane
let convoTime = null;  // threadTimeSplit of that thread (the role bars read it)
const TAIL_SLACK = 60; // px from the bottom that still counts as tailing

function convoAtBottom() {
  return convoEl.scrollHeight - convoEl.scrollTop - convoEl.clientHeight < TAIL_SLACK;
}
// User-initiated jumps animate (the one scroll the motion budget
// allows); render-time tail sticking stays instant — animating every
// live append would be constant motion.
const REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
function convoScrollTo(top) {
  if (convoEl.scrollTo && !REDUCED_MOTION) convoEl.scrollTo({ top, behavior: 'smooth' });
  else convoEl.scrollTop = top;
}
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
function syncOutlineCur() {
  if (!convoEl.querySelectorAll || !threadsEl.querySelectorAll) return;
  const turns = convoEl.querySelectorAll('.turn');
  const cbox = convoEl.getBoundingClientRect ? convoEl.getBoundingClientRect() : null;
  let idx = -1;
  for (let i = 0; i < turns.length; i++) {
    const el = turns[i];
    if (!cbox || !el.getBoundingClientRect) { idx = i; break; }
    if (el.getBoundingClientRect().bottom - cbox.top > 24) { idx = i; break; }
  }
  let cur = null;
  for (const row of threadsEl.querySelectorAll('a.tturn[data-turn]')) {
    const v = +row.dataset.turn;
    if (idx >= 0 && v <= idx) cur = row;
    row.classList.remove('cur');
  }
  if (cur) cur.classList.add('cur');
}
let rpReadQueued = false;
function rpSyncRead() {
  if (!rpRead || !rpRead.style) return;
  if (replay.active || view !== 'session') { rpRead.style.display = 'none'; return; }
  const sc = rpScale();
  if (!sc || !convoEl.querySelectorAll) { rpRead.style.display = 'none'; return; }
  const cbox = convoEl.getBoundingClientRect ? convoEl.getBoundingClientRect() : null;
  let ts = 0;
  for (const el of convoEl.querySelectorAll('.turn[data-ts]')) {
    if (!cbox || !el.getBoundingClientRect) { ts = parseFloat(el.dataset.ts); break; }
    if (el.getBoundingClientRect().bottom - cbox.top > 24) { ts = parseFloat(el.dataset.ts); break; }
  }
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
  if (target.getBoundingClientRect && convoEl.getBoundingClientRect) {
    convoScrollTo(convoEl.scrollTop + target.getBoundingClientRect().top - convoEl.getBoundingClientRect().top - 8);
  }
  tailPill.classList.remove('show');
  rpQueueSyncRead();
}

function renderConvoPane(t) {
  const sameThread = convoKey === t.key;
  const stick = sameThread && convoAtBottom();
  const prevTop = convoEl.scrollTop;
  const prevHeight = convoEl.scrollHeight;
  // Fold state survives re-renders positionally: turns only mutate at the
  // tail (new turns append; the last one re-reconstructs), so details N
  // is the same fold before and after for everything the user toggled.
  const foldState = sameThread
    ? Array.prototype.map.call(convoEl.querySelectorAll('details'), d => d.open)
    : null;
  let chips = '';
  // The face model is the one with the most output tokens; a mid-session
  // /model switch shows as "+N" with the per-model split in the tooltip.
  const mextra = Math.max(0, Object.keys(t.models || {}).length - 1);
  chips += kv('model', (t.model || '?') + (mextra ? ' +' + mextra : ''), 'model', modelTitle(t));
  const wf = threadWireFacts(t, t.model);
  if (wf.effs.length) chips += kv('effort', wf.effs.join(' / '), '', 'Requested reasoning effort for ' + t.model + ' across this thread');
  chips += kv('requests', t.usage.requests);
  chips += kv('input', t.usage.input.toLocaleString());
  chips += kv('output', t.usage.output.toLocaleString());
  if (t.usage.cacheRead || t.usage.cacheWrite) {
    chips += kv('cache',
      (t.usage.cacheRead ? '\u2193' + fmtCompact(t.usage.cacheRead) : '') +
      (t.usage.cacheRead && t.usage.cacheWrite ? ' ' : '') +
      (t.usage.cacheWrite ? '\u2191' + fmtCompact(t.usage.cacheWrite) : ''),
      t.usage.cacheRead ? 'ok' : 'warn',
      'prompt cache totals over this thread\u2019s requests \u2014 \u2193 read, \u2191 written');
  }
  if (t.usage.cost) chips += kv('cost', fmtCost(t.usage.cost), '', 'estimated from sticker pricing \u2014 sum over this thread\u2019s requests');
  // Where the wall-clock went (dsh's Trajectory lanes — Input / Model /
  // Tools — read off cctrace's own pairs, see threadTimeSplit). One
  // chip, the split in the hover; every figure is a wire timestamp.
  convoTime = threadTimeSplit(t, pairOf);
  if (convoTime.steps > 1) {
    const tb = ['model ' + fmtSpan(convoTime.model)];
    if (convoTime.tools) tb.push('tools ' + fmtSpan(convoTime.tools));
    if (convoTime.waiting) tb.push('waiting ' + fmtSpan(convoTime.waiting));
    if (convoTime.between) tb.push('between turns ' + fmtSpan(convoTime.between));
    chips += kv('time', tb.join(' \u00b7 '), '',
      'where this thread\u2019s ' + fmtSpan(convoTime.wall) + ' went, from the wire alone \u2014 model: the requests\u2019 own durations; tools: the gap after a reply that made tool calls until the same working loop\u2019s next request (one gap may cover several calls run in parallel); waiting: such a gap after a reply with no tool call (the harness came back on its own); between turns: the gap before the next prompt. Failed and superseded requests are not on the path.');
  }
  // Error metrics, reported separately — a failed wire request and a
  // failed tool call are different problems (idea: error rate per thread).
  const eu = t.usage;
  if (eu.wireErrors) {
    const r = pctOf(eu.wireErrors, eu.requests);
    chips += kv('req errors', eu.wireErrors + ' of ' + eu.requests + (r ? ' (' + r + ')' : ''), 'err',
      'requests that failed: no response, HTTP 4xx/5xx, or an in-stream error event');
  }
  if (eu.truncated) chips += kv('truncated', String(eu.truncated), 'err', 'streams the upstream dropped mid-response');
  if (eu.toolErrors) {
    const r = pctOf(eu.toolErrors, eu.toolUses);
    chips += kv('tool errors', eu.toolErrors + ' of ' + eu.toolUses + (r ? ' (' + r + ')' : ''), 'err',
      'tool_result blocks flagged is_error, over all tool calls in this thread');
  }
  if (eu.rewound) chips += kv('superseded', String(eu.rewound), '',
    'exchanges that left the conversation history \u2014 /rewind, an edited message, or an ephemeral injected exchange (recap, notices); the wire pairs are kept, never lost');
  if (eu.unattributed) chips += kv('unplaced', String(eu.unattributed), '',
    'wire requests whose reply matches no turn in the reconstruction (reply superseded before it entered history)');
  // The context view is the same thread through the other lens — what
  // each request's window was assembled from.
  chips += '<a class="turn-wire" href="' + ctxHash(t.key, ctxMode) + '" title="context view\nThis thread\u2019s context window over time \u2014 an interactive overview, then the window decomposed, the record stream, or what changed it.">context \u2192</a>';
  // The pane renders as a PARTS array — one string per top-level node —
  // so live re-renders can patch only the nodes whose html actually
  // changed (see the apply step below).
  if (sessionChips.innerHTML !== chips) sessionChips.innerHTML = chips;
  const parts = [];
  if (t.agentOf) {
    parts.push('<div class="agent-note">subagent run' +
      (t.agentOf.agentType ? ' \u00b7 [' + escapeHtml(t.agentOf.agentType) + '] ' + escapeHtml(t.agentOf.description || '') : '') +
      ' \u2014 dispatched by <a href="' + threadHash(t.agentOf.thread) + '"' +
      ' data-key="' + escapeHtml(t.agentOf.thread) + '" data-tuid="' + escapeHtml(t.agentOf.toolUseId || '') + '"' +
      ' onclick="return jumpToParent(event, this)"' +
      ' data-tip="back to the dispatching thread\n---\n> opens the parent at its spawn turn">parent thread \u21b0</a></div>');
  }
  if (t.system) parts.push(renderSystem(t.system));
  if (t.tools && t.tools.length) parts.push(renderTools(t.tools));
  const results = buildToolResultIndex(t.turns);
  // Rewound exchanges mark their divergence point (devlog 2026-07-17
  // decision 4: keep + mark, never lose) — the erased branch's wire
  // pair stays one click away.
  const rewoundAt = {};
  for (const r of (t.rewound || [])) (rewoundAt[r.at] = rewoundAt[r.at] || []).push(r.pairId);
  // Compact boundaries mark where the request body sent to the API
  // changed completely — keyed by FULL turn index (same clock as
  // rewoundAt), rendered as a dashed divider the conversation flows
  // through.
  const compactAt = {};
  for (const c of (t.compactions || [])) (compactAt[c.at] = compactAt[c.at] || []).push(c);
  // Failed-request runs at their timeline position (same clock as
  // rewoundAt): one quiet line per run, wire pair linked. Positions
  // past the last turn (a trailing failure) clamp to just after it.
  const failedAt = {};
  for (const e of (t.failed || [])) {
    const at = Math.max(0, Math.min(e.at, t.turns.length));
    (failedAt[at] = failedAt[at] || []).push(e);
  }
  // Epoch dividers: a quiet rule where a /model switch takes over —
  // placed BEFORE the prompt that the new model answered (everything
  // below the line is that model's run). Keyed by visible-turn ordinal,
  // the same indexing threadEpochs emits and the epoch rows jump to.
  const epochAt = {};
  const eps = t.epochs || [];
  for (let i = 1; i < eps.length; i++) epochAt[eps[i].from] = eps[i];
  let ti = 0;
  let vi = 0;
  // Working-loop ordinals, same numbering as the outline: the user head
  // and the final response of each loop carry turnNN; intermediate
  // agent-work messages carry none — they are inside the turn.
  const cvis = t.turns.filter(x => !x.toolResultsOnly);
  const cloops = loopTurns(cvis);
  const cts = turnTimes(cvis);
  const viOrd = {};
  const viStep = {}; // intermediate steps carry "01.3" — same address as the outline
  for (let li = 0; li < cloops.length; li++) {
    const L = cloops[li];
    if (L.head != null) viOrd[L.head] = li;
    if (L.final != null) viOrd[L.final] = li;
    if (L.head == null && L.members.length) viOrd[L.members[0]] = li;
    for (const v of L.members) {
      if (v !== L.final && L.steps && L.steps[v])
        viStep[v] = (li + 1 < 10 ? '0' + (li + 1) : '' + (li + 1)) + '.' + L.steps[v];
    }
  }
  // The turn sitting AT a rewrite-mode boundary is the injected
  // continuation summary — tagged by position, not by matching
  // harness strings that can change under us.
  const sumTurnAt = {};
  for (const c of (t.compactions || [])) if (c.mode === 'rewrite') sumTurnAt[c.at] = 1;
  for (const turn of t.turns) {
    const marks = rewoundAt[ti];
    const cms = compactAt[ti];
    const fails = failedAt[ti];
    const isSummary = !!sumTurnAt[ti];
    ti++;
    if (cms) for (const c of cms) {
      const rw = c.mode === 'rewind';
      parts.push('<div class="cmark" title="' +
        escapeHtml('the request body sent to the API changed completely here \u2014 ' +
          (rw ? 'history was truncated back to an earlier point (/rewind or an edited message); the turns above left the conversation history, their wire pairs are kept'
            : (c.mode === 'rewrite' ? 'history replaced by a continuation summary' : 'older turns folded, recent tail kept') +
              '; everything above survives only in that form')) + '">' +
        '<a href="#/p/' + encodeURIComponent(c.pairId) + '">' +
        (rw ? 'rewound \u00b7 history stepped back' : 'compacted \u00b7 context rewritten') + ' \u00b7 ' +
        c.fromTurns + ' \u2192 ' + c.toTurns + ' turns \u00b7 wire</a></div>');
    }
    if (marks) for (const pid of marks) {
      parts.push('<div class="rewound-mark" title="an exchange here left the conversation history — /rewind, an edited message, or an ephemeral injected exchange (recap, notices); its wire pair is kept">superseded exchange \u00b7 <a href="#/p/' + encodeURIComponent(pid) + '">wire</a></div>');
    }
    if (fails) {
      parts.push('<div class="rewound-mark errrun-mark" title="failed wire requests at this position \u2014 no reply entered the conversation; retries at the same history position">' +
        (fails.length > 1 ? fails.length + ' failed requests' : 'failed request') + ' \u00b7 <a href="#/p/' + encodeURIComponent(fails[0].pairId) + '">wire</a></div>');
    }
    if (turn.toolResultsOnly) continue; // results fold into their tool_use
    if (epochAt[vi] !== undefined) {
      parts.push('<div class="epoch-mark" title="/model switch \u2014 the conversation continues, a different model answers from here">\u2192 ' + escapeHtml(shortModel(epochAt[vi].model) || '?') + effortHtml(threadWireFacts({ turns: cvis.slice(epochAt[vi].from, epochAt[vi].to + 1) }, epochAt[vi].model).effs.join(' / ')) + '</div>');
    }
    try { parts.push(renderSessionTurn(turn, results, viOrd[vi] != null ? viOrd[vi] : null, isSummary, viStep[vi] || '', cts[vi] || 0)); }
    catch (e) { parts.push(brokenItem('turn', turn && turn.pairId, e)); }
    vi++;
  }
  // Trailing failures: the storm after the last completed turn.
  const tailFails = failedAt[t.turns.length];
  if (tailFails) {
    parts.push('<div class="rewound-mark errrun-mark" title="failed wire requests at this position \u2014 no reply entered the conversation; retries at the same history position">' +
      (tailFails.length > 1 ? tailFails.length + ' failed requests' : 'failed request') + ' \u00b7 <a href="#/p/' + encodeURIComponent(tailFails[0].pairId) + '">wire</a></div>');
  }
  applyConvoParts(t, parts, foldState, sameThread);
  convoKey = t.key;
  if (!sameThread) {
    convoEl.scrollTop = IS_READING ? 0 : convoEl.scrollHeight;
    tailPill.classList.remove('show');
  } else if (stick) {
    convoToBottom();
  } else {
    convoEl.scrollTop = prevTop;
    // The pill means "the live tail moved" — replay reveals are the
    // cursor's doing, not new activity.
    if (convoEl.scrollHeight > prevHeight && !replay.active) tailPill.classList.add('show');
  }
}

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
    unclampLastTurn();
    tipDetachedGuard();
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
    // Expand state rides along too: a final answer the user expanded (or
    // unclampLastTurn did) must not snap back when its node re-renders.
    const oc = old.querySelectorAll('.msg-box'), nc = nu.querySelectorAll('.msg-box');
    for (let j = 0; j < oc.length && j < nc.length; j++) {
      if (oc[j].classList.contains('open') && !nc[j].classList.contains('open')) {
        const btn = nc[j].querySelector(':scope > .msg-box-h > .msg-box-x');
        if (btn) window.toggleBox(btn);
      }
    }
    convoEl.replaceChild(nu, old);
  }
  const grew = parts.length > convoParts.length;
  for (let i = convoParts.length; i < parts.length; i++) {
    const tmp = document.createElement('div');
    tmp.innerHTML = parts[i];
    if (tmp.firstElementChild) convoEl.appendChild(tmp.firstElementChild);
  }
  while (convoEl.children.length > parts.length) convoEl.removeChild(convoEl.lastElementChild);
  convoParts = parts;
  if (grew) unclampLastTurn(); // a new tail turn = a new final answer
  tipDetachedGuard();
}
