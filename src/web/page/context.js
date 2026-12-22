// ---- Context view ----
// What the model's context window was assembled from, request by
// request (docs/design/context-view.md; the idea owes dsh-context).
// Four sections over the SELECTED thread (selection shared with the
// sessions view): current composition, per-step history chart, context
// events, and a per-step browser. cctrace's edge over an event-log
// fold: the wire carries the assembled context (a request body, or for
// a message-thread continue the chain it extends, ctxThreadBody), so
// each step is exact, and each carries the provider-reported prompt
// tokens to anchor the estimates against.

// Timeline + step-address cache: recompute only when the selected
// thread gained pairs (per-pair composition/usage memoize on the pair).
// Keyed by THREAD, not one slot: a trace holds many sessions and many
// threads, and switching between them must not re-walk every body.
// Bounded (oldest entry evicted) so a 40-thread trace can't pin 40
// timelines in memory.
const ctxTlCache = new Map();
const CTX_TL_KEEP = 8;
function ctxData(t) {
  const key = t.key + ':' + t.pairIds.length + ':' + pairs.length;
  let hit = ctxTlCache.get(t.key);
  if (!hit || hit.key !== key) {
    const tpairs = t.pairIds.map(id => pairOf(id)).filter(Boolean);
    const tl = contextTimeline(tpairs, t.compactions, pairOf);
    // pairId -> {ord, step}: the outline's working-loop address for
    // each wire request — bars and events speak "turn 04 · step 2",
    // the same numbering the sessions rail uses.
    const vis = (t.turns || []).filter(x => !x.toolResultsOnly);
    const loops = loopTurns(vis);
    const addr = {};
    for (let li = 0; li < loops.length; li++) {
      const L = loops[li];
      for (const v of L.members) {
        const turn = vis[v];
        // vi = the VISIBLE turn index: what jumpToTurn addresses, so a
        // bar in the history chart can land on its turn in the rail.
        if (turn && turn.role === 'assistant' && turn.pairId) addr[turn.pairId] = { ord: li, step: (L.steps && L.steps[v]) || 0, vi: v };
      }
    }
    // The cost reading of the same steps (docs/design/cost.md): the
    // thread's bill by component, and the steps that re-bought a
    // prefix a warm cache would have read. The bumps join the context
    // events in ONE time-ordered list — the events deck answers "what
    // moved my window", and a cost bump is the same question about
    // the bill.
    const cost = threadCostSplit(tpairs);
    const bumps = costEvents(tpairs, tl.events);
    const events = bumps.length
      ? tl.events.concat(bumps).sort((a, b) => (a.t || 0) - (b.t || 0))
      : tl.events;
    hit = { key, tl, addr, cost, bumps, events, split: threadTimeSplit(t, pairOf) };
    ctxTlCache.delete(t.key);
    ctxTlCache.set(t.key, hit);
    while (ctxTlCache.size > CTX_TL_KEEP) ctxTlCache.delete(ctxTlCache.keys().next().value);
  }
  return hit;
}

// Cheap per-thread context stat for the thread strip: peak assembled
// prompt (provider-reported, extractCallInfo memoizes on the pair), the
// step count, compaction count. No composition walk — the strip must
// stay affordable for EVERY thread in the trace, not just the selected
// one.
const ctxStatCache = new Map();
function ctxThreadStat(t) {
  const key = t.pairIds.length + ':' + pairs.length;
  const hit = ctxStatCache.get(t.key);
  if (hit && hit.key === key) return hit;
  let peak = 0, steps = 0, lastAt = 0;
  for (const id of t.pairIds) {
    const p = pairOf(id);
    if (!p || !wireDialect(p)) continue;
    steps++;
    if (p.request && p.request.timestamp > lastAt) lastAt = p.request.timestamp;
    if (!p.response || p.response.status >= 400) continue;
    const ci = p._ci || (p._ci = extractCallInfo(p));
    const tot = (ci.input || 0) + (ci.cacheRead || 0) + (ci.cacheWrite || 0);
    if (tot > peak) peak = tot;
  }
  const out = { key, peak, steps, lastAt, cuts: (t.compactions || []).length };
  ctxStatCache.set(t.key, out);
  return out;
}

// Where a FOLDED step's composition came from, in one clause. The fold
// takes bytes, not the reading: either the sums were stamped as the
// body went (exact), or they were read off the request that kept the
// same history (derived). Empty for a step that carries its own body.
// A message-thread continue whose chain lost bytes to the fold still
// adds up: every link kept the sums of what it carried.
function ctxFoldNote(s) {
  if (!s) return '';
  if (!s.stub) return s.unresolved && s.sums ? ' \u00b7 thread bodies folded; these sums were added up from what each step carried' : '';
  if (s.stamped) return ' \u00b7 body folded; these sums were measured before it went';
  if (s.derived) return ' \u00b7 body folded; composition from the request that kept the history';
  return '';
}

function ctxOrdLbl(addr, pairId) {
  const a = addr && addr[pairId];
  if (!a) return '';
  const o = a.ord + 1 < 10 ? '0' + (a.ord + 1) : '' + (a.ord + 1);
  return 'turn ' + o + (a.step > 1 ? ' \u00b7 step ' + a.step : '');
}

// The thread's context window: models.dev limit.context (modelWindow),
// 1m when the wire's anthropic-beta header says context-1m. 0 = unknown
// — occupancy renders without a %, never a made-up denominator.
function ctxWindowOf(t) {
  const wf = threadWireFacts(t);
  if (wf.ctx1m) return 1000000;
  return modelWindow(t.model);
}

function ctxStepTotal(s) { return s.actualIn != null ? s.actualIn : s.est; }

// The way back into the timeline: a step is a turn's wire request, so
// the context view links to that turn in the sessions rail (the reverse
// of the convo pane's "context →"). Only for steps the outline
// could address — a superseded or unattributed request has no turn
// to land on, and we do not invent one.
function ctxTurnLink(s, addr) {
  const a = addr && addr[s.pairId];
  if (!a || a.vi == null || !ctxThreadKey) return '';
  return '<a class="turn-wire" href="' + threadHash(ctxThreadKey) + '"' +
    ' onclick="return ctxJumpTurn(event, this)" data-key="' + escapeHtml(ctxThreadKey) + '" data-vi="' + a.vi + '"' +
    ' title="open this step in the sessions timeline">' + escapeHtml(ctxOrdLbl(addr, s.pairId)) + ' →</a>';
}
window.ctxJumpTurn = function(e, el) {
  e.preventDefault();
  setView('session');
  history.replaceState(null, '', threadHash(el.dataset.key));
  showSession(el.dataset.key);
  jumpToTurn(el.dataset.key, +el.dataset.vi);
  return false;
};

// Column segments for one step, stacked bottom-up in CTX_CATS order.
function ctxColSegs(s) {
  if (!s.sums || !s.est) return '<span class="cx-seg-stub" style="height:100%"></span>';
  let h = '';
  for (const c of CTX_CATS) {
    const v = s.sums[c.id];
    if (!v) continue;
    h += '<span class="cx-seg-v" style="height:' + ((v / s.est) * 100).toFixed(2) + '%;background:' + c.color + '"></span>';
  }
  return h;
}

function ctxBarTip(s, addr, extra) {
  const bits = [];
  const at = ctxOrdLbl(addr, s.pairId);
  bits.push((at || 'wire request') + (s.model ? ' \u00b7 ' + shortModel(s.model) : ''));
  if (extra) bits.push(extra);
  if (s.t) bits.push(fmtDateTime(new Date(s.t * 1000)));
  // A folded body is not a missing composition: the fold stamps the
  // sums it measured, and the request that kept the history carries
  // the rest. Only a fold with neither says nothing.
  if (s.sums) bits.push('estimated \u2248' + fmtCompact(s.est) + (s.stub ? ctxFoldNote(s) : ''));
  else if (s.stub) bits.push('request body folded \u2014 composition unavailable, usage kept');
  if (s.actualIn != null) {
    bits.push('actual prompt ' + fmtCompact(s.actualIn) + ' \u00b7 output ' + fmtCompact(s.out));
    // Cache behavior is the step's cost story: a healthy step reads
    // most of its prompt from cache; a cold step after a compaction
    // (or an expired TTL) re-bills the whole prefix.
    if (s.cacheRead > 0) bits.push('cache read ' + fmtCompact(s.cacheRead) + ' (' + Math.round((s.cacheRead / s.actualIn) * 100) + '% of prompt)');
    else bits.push('cache read 0 \u2014 cold: the whole prompt billed at full input price');
  }
  else if (s.failed) bits.push('request FAILED \u2014 no response; the bar shows what was SENT');
  if (s.mark === 'compact') bits.push('\u2702 compaction \u2014 the history above was folded');
  else if (s.mark === 'rewrite') bits.push('\u2702 full rewrite \u2014 history replaced by a continuation summary');
  else if (s.mark === 'rewind') bits.push('\u2702 rewind \u2014 history stepped back to an earlier point');
  return bits.join('\n') + '\n---\n> click pins \u00b7 drag selects a range';
}

function showContext(key, sub) {
  const threads = getThreads();
  if (!threads.length) {
    contextEl.innerHTML = '<div class="empty">No model calls captured yet.</div>';
    return;
  }
  const sel = resolveThreadSel(threads, key, sub);
  sessionSelKey = sel.key;
  renderContextView(sel);
}

// ---- the record stream (the "stream" deck) ----
// The thread as one linear stream of records — trajectoryRecords in
// src/context.ts. It shipped as its own tab in 0.44 and that was the
// error this rebuild corrects: it is not a second view of a thread,
// it is a READING of the same selection the overview owns. So it is a
// deck beside "window" and "events", scoped by the brushed range, and
// the thread identity / the time totals it used to carry in its own
// head now live where they belong (the page head, the margin).
// The level toggle (archify's MAP/READ/FULL) filters, never summarizes.
let tjLevel = localStorage.getItem('cctrace-tj-level') || 'full';
if (tjLevel !== 'full' && tjLevel !== 'read' && tjLevel !== 'map') tjLevel = 'full';
let tjFilter = 'all';     // 'all' or a record kind
let tjQuery = '';
let tjSel = null;         // selected record index (_i), preserved across re-renders
let tjCurThread = null;
let tjRecs = [];          // the current thread's full records (each carries _i)
let tjResults = {};       // tool_use id -> result, for the inspector
let tjPage = 0;
let tjPageKey = '';
const TJ_PAGE_SIZE = 200;
const TJ_KIND_COLOR = { system: '#8957e5', user: '#3fb950', context: '#db61a2', assistant: '#4184e4', tool: '#39c5cf' };
const TJ_KINDS = ['all', 'user', 'context', 'assistant', 'tool'];

function tjBadge(r) {
  const k = r.kind;
  const txt = k === 'assistant' ? (r.think ? 'THINK' : 'ASSIST') : k.toUpperCase();
  const c = r.think ? 'var(--text-faint)' : (TJ_KIND_COLOR[k] || 'var(--text-faint)');
  return '<span class="tj-badge" style="--tjc:' + c + '">' + txt + '</span>';
}

// The picked record, opened — the inspector's content facet on the
// stream deck. A tool shows call + result via the detail-panel's own
// tool renderer; a system record its blocks; anything else its block.
// The inspector's head names kind, turn.step and weight; the wire and
// the schema are facets of their own.
function renderTjDetail(r, results) {
  if (!r) return '<div class="cx-note">pick a record to open it</div>';
  let body = '';
  try {
    if (r.kind === 'system') body = renderSystem((r.block && r.block.blocks) || []);
    else if (r.kind === 'tool') body = renderBlockS(r.block, results, true);
    else body = renderBlock(r.block, r.kind === 'assistant');
  } catch (e) { body = brokenItem('record', r.pairId, e); }
  return body;
}

// The stream deck's own controls — level, kind, search — for the deck
// bar's right side. They belong to this reading, not to the page.
function renderStreamControls(hidden) {
  const lvlBtn = (v, lbl, tip) => '<button class="tj-lvl' + (tjLevel === v ? ' active' : '') + '" data-tjlvl="' + v + '" title="' + tip + '">' + lbl + '</button>';
  const kindBtn = k => '<button class="tj-kind' + (tjFilter === k ? ' active' : '') + '" data-tjkind="' + k + '"' +
    (k !== 'all' ? ' style="--tjc:' + (TJ_KIND_COLOR[k] || 'var(--text-faint)') + '"' : '') + '>' + k + '</button>';
  return '<span class="tj-toolbar">' +
    (hidden ? '<span class="tj-hidden">' + hidden + ' hidden at this level</span>' : '') +
    '<span class="tj-lvls" title="detail level — the stream is always complete; the level decides what earns a row">' +
      lvlBtn('map', 'map', 'skeleton: the human’s turns and the tool calls') +
      lvlBtn('read', 'read', 'drop the budget banners and bare thinking; keep the substance') +
      lvlBtn('full', 'full', 'every record') + '</span>' +
    '<span class="tj-kinds">' + TJ_KINDS.map(kindBtn).join('') + '</span>' +
    '<input type="text" class="tj-search" id="tj-search" placeholder="find in stream…" value="' + escapeHtml(tjQuery) + '">' +
    '</span>';
}

// Build the thread's records once per render. Returns the leveled set
// (records + how many the level hid), which the deck bar captions.
let tjCache = { key: '', n: -1 };
function tjBuild(t) {
  if (!tjCurThread || tjCurThread.key !== t.key) tjSel = null; // an index means nothing in another thread
  tjCurThread = t;
  // The deck bar states the record count in every mode, so this walk
  // runs on every render — memoized on (thread, spine length), which
  // is exactly what a live pair changes.
  const n = (t.turns || []).length;
  if (tjCache.key !== t.key || tjCache.n !== n) {
    tjRecs = trajectoryRecords(t);
    tjRecs.forEach((r, i) => { r._i = i; });
    tjResults = {};
    for (const r of tjRecs) if (r.kind === 'tool' && r.block && r.block.id) tjResults[r.block.id] = r.result;
    tjCache = { key: t.key, n };
  }
  // No default pick: the inspector opens when the reader asks, and a
  // stale index past the end (the thread shrank) names nothing.
  if (tjSel != null && tjSel >= tjRecs.length) tjSel = null;
  return trajectoryAtLevel(tjRecs, tjLevel);
}

// The brushed range, in RECORD space. The stream is one contiguous run
// in spine order, so a range of wire steps is a contiguous SLICE of
// it: from the first record attributed to the range's first step to
// the last attributed to its last. It cannot be a pairId membership
// test — most of a long spine has no wire pair of its own (the
// history came in on request bodies whose own requests were never
// captured, or live in a prior trace), and keeping every
// unattributed record made a 5-of-26 brush drop 47 rows out of 417.
// Bounds are computed over the FULL record list, so the slice means
// the same thing at every detail level.
function tjRangeBounds(ids) {
  if (!ids) return null;
  let lo = -1, hi = -1;
  for (let i = 0; i < tjRecs.length; i++) {
    const id = tjRecs[i].pairId;
    if (id && ids[id]) { if (lo === -1) lo = i; hi = i; }
  }
  return lo === -1 ? { lo: 0, hi: -1 } : { lo, hi };
}

// The stream, as HTML, sliced to the brushed range — the same
// selection the overview shows, so a dragged window and the rows
// under it can never disagree.
function renderCtxStream(leveled, bounds) {
  let shown = leveled.records;
  if (bounds) shown = shown.filter(r => r._i >= bounds.lo && r._i <= bounds.hi);
  if (tjFilter !== 'all') shown = shown.filter(r => r.kind === tjFilter);
  const q = tjQuery.trim().toLowerCase();
  if (q) shown = shown.filter(r => (r.label + ' ' + (r.detail || '')).toLowerCase().indexOf(q) !== -1);
  const pageKey = [tjCurThread && tjCurThread.key, tjLevel, tjFilter, q, bounds && bounds.lo, bounds && bounds.hi].join('|');
  if (pageKey !== tjPageKey) { tjPageKey = pageKey; tjPage = 0; }
  const pageCount = Math.max(1, Math.ceil(shown.length / TJ_PAGE_SIZE));
  tjPage = Math.min(tjPage, pageCount - 1);
  const pageStart = tjPage * TJ_PAGE_SIZE;
  // A pick outside the slice would leave the inspector showing a
  // record the list does not have — drop it. An in-slice pick is the
  // reader's and survives.
  if (bounds && tjSel != null && (tjSel < bounds.lo || tjSel > bounds.hi)) tjSel = null;
  let rows = '';
  let lastOrd = -2;
  for (const r of shown.slice(pageStart, pageStart + TJ_PAGE_SIZE)) {
    if (r.ord !== lastOrd && r.ord != null) {
      rows += '<div class="tj-turn">turn ' + (r.ord + 1 < 10 ? '0' + (r.ord + 1) : r.ord + 1) + '</div>';
      lastOrd = r.ord;
    }
    const isTool = r.kind === 'tool';
    // The agent's persistent memory carries its mark into the record
    // stream too (item 14) — same label, same ink, same brain.
    const mem = isTool && r.block ? memoryOp(r.block.name, r.block.input) : null;
    rows += '<a class="tj-row tj-k-' + r.kind + (r.think ? ' tj-think' : '') + (r.err ? ' tj-err' : '') +
        (mem ? ' tj-mem' : '') +
        (r._i === tjSel ? ' sel' : '') + '" href="#" data-tj="' + r._i + '" style="--tjc:' + (mem ? 'var(--memory)' : TJ_KIND_COLOR[r.kind] || 'var(--text-faint)') + '">' +
      tjBadge(r) +
      (mem ? '<span class="tj-ico">' + ICON_MEMORY + '</span>' : '') +
      '<span class="tj-label' + (isTool ? ' tj-mono' : '') + '">' + escapeHtml(mem ? memoryLabel(mem) : r.label) + '</span>' +
      (isTool && r.detail ? '<span class="tj-arrow">→</span><span class="tj-result">' + escapeHtml(r.detail) + '</span>' : '') +
      '<span class="tj-gap"></span>' +
      '<span class="tj-tok">≈' + fmtCompact(r.tokens) + '</span>' +
    '</a>';
  }
  if (!shown.length) rows = '<div class="cx-note">no records match this ' + (bounds ? 'range/filter' : 'filter') + '</div>';
  const pager = pageCount > 1 ? '<div class="tj-pagination">' +
    '<span>' + (pageStart + 1) + '-' + Math.min(pageStart + TJ_PAGE_SIZE, shown.length) + ' of ' + shown.length + ' records</span>' +
    '<button class="icon-btn" data-tjpage="' + (tjPage - 1) + '" aria-label="Previous records" title="Previous records"' + (tjPage === 0 ? ' disabled' : '') + '>' + UI_ICONS.arrowLeft + '</button>' +
    '<span>Page ' + (tjPage + 1) + ' of ' + pageCount + '</span>' +
    '<button class="icon-btn" data-tjpage="' + (tjPage + 1) + '" aria-label="Next records" title="Next records"' + (tjPage + 1 === pageCount ? ' disabled' : '') + '>' + UI_ICONS.arrowRight + '</button></div>' : '';
  return '<div class="tj-list" id="tj-list">' + rows + '</div>' + pager;
}

// The stream's own wiring. A row click is a PICK: it opens the record
// in the inspector in place (no navigation, like the requests list);
// the level/kind/search controls repaint just the deck, so the
// overview above never flickers.
function wireCtxStream(root, repaint) {
  root.querySelectorAll('[data-tjpage]').forEach(b => b.addEventListener('click', () => {
    tjPage = Math.max(0, +b.dataset.tjpage);
    repaint();
    const main = document.getElementById('cx-deck-main');
    if (main) main.scrollTop = 0;
  }));
  root.querySelectorAll('.tj-row').forEach(a => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      tjSel = +a.dataset.tj;
      ctxInspOpen = true;
      root.querySelectorAll('.tj-row.sel').forEach(x => x.classList.remove('sel'));
      a.classList.add('sel');
      ctxRepaintInsp();
    });
  });
}

// ---- the inspector: ONE right panel for every deck ----
// A pick — an icicle node, a stream record, an event row — opens it;
// × / Esc closes it and the deck takes the whole width back. Inside,
// a head that names the picked thing, then a VERTICAL rail of facets
// beside the facet's body. The facets are the questions the wire can
// answer about the pick, and only those: content (what it is), schema
// (a tool's declared schema in the carrying request), origin (when it
// entered the window and how many requests re-sent it), wire (the
// request that carried it). A facet that would only say "n/a" is not
// offered, so the rail never lists a dead tab.

// What is picked on the current deck, resolved against what that deck
// drew last. Null = nothing to open. The key names the pick, so a
// repaint can tell "same thing, live pair" from "a different thing".
function ctxPick() {
  if (ctxMode === 'window') {
    const path = ctxLastFl && ctxSelKey ? ctxFlameFind(ctxLastFl.root, ctxSelKey) : null;
    const hit = path && path[path.length - 1];
    return hit ? { kind: 'node', key: 'n:' + ctxGraphAt + ':' + hit.key, hit, item: hit.item || null, pairId: ctxGraphAt } : null;
  }
  if (ctxMode === 'stream') {
    const r = tjSel != null ? tjRecs[tjSel] : null;
    return r ? { kind: 'rec', key: 'r:' + (tjCurThread ? tjCurThread.key : '') + ':' + tjSel, r, pairId: r.pairId || null } : null;
  }
  if (ctxMode === 'events' && ctxEvSel) {
    const run = ctxEvRolled.find(x => x.key === ctxEvSel.key && x.ev.pairId === ctxEvSel.pairId);
    return run ? { kind: 'ev', key: 'e:' + run.key + ':' + run.ev.pairId, run, ev: run.ev, pairId: run.ev.pairId || null } : null;
  }
  return null;
}

const CX_FACET_TIP = {
  content: 'what it is \u2014 rendered as in the requests detail panel',
  schema: 'the tool\u2019s declared schema in the request that carried this call, and what it costs to keep loaded',
  origin: 'when it entered the window, and how many requests have re-sent it since',
  wire: 'the request that carried it \u2014 model, timing, usage, cost',
};
function ctxPickTool(pick) {
  if (pick.kind === 'rec') return pick.r.kind === 'tool' ? pick.r.toolName : '';
  if (pick.kind === 'node') return pick.item && pick.item.kind === 'tool_use' ? pick.item.toolName : '';
  return '';
}
function ctxFacetsOf(pick) {
  const out = ['content'];
  if (!pick) return out;
  const carried = !!(pick.pairId && pairOf(pick.pairId));
  if (ctxPickTool(pick) && carried) out.push('schema');
  const hasOrigin = pick.kind === 'rec' ? (pick.r.kind !== 'system' && carried)
    : pick.kind === 'node' ? !!(pick.item && pick.item.ti != null && pick.item.ti >= 0 && carried)
    : false;
  if (hasOrigin) out.push('origin');
  if (carried) out.push('wire');
  return out;
}

// The head: what is picked, in the vocabulary of the deck it came from.
function ctxInspHead(pick) {
  const x = '<button class="icon-btn cx-insp-x" data-cxinsp="close" aria-label="Close inspector" title="Close inspector (Esc)">' + UI_ICONS.x + '</button>';
  if (pick.kind === 'node') {
    const h = pick.hit;
    return '<span class="cx-dot" style="--cx:' + (h.color || 'var(--text-faint)') + '"></span>' +
      '<span class="cx-insp-t">' + escapeHtml(h.label) + '</span>' +
      (h.n > 1 ? '<span class="cx-insp-n">' + h.n + ' items</span>' : '') +
      '<span class="cx-insp-tok">\u2248' + fmtCompact(h.tokens) + ' \u00b7 ' + ctxPctStr(h.tokens, ctxFlameTotal) + ' of the request</span>' + x;
  }
  if (pick.kind === 'rec') {
    const r = pick.r;
    const addr = r.ord != null ? 'turn ' + (r.ord + 1 < 10 ? '0' + (r.ord + 1) : r.ord + 1) + (r.step > 0 ? ' \u00b7 step ' + r.step : '') : '';
    return tjBadge(r) + '<span class="cx-insp-t">' + escapeHtml(r.label) + '</span>' +
      (addr ? '<span class="cx-insp-addr">' + addr + '</span>' : '') +
      '<span class="cx-insp-tok">\u2248' + fmtCompact(r.tokens) + '</span>' + x;
  }
  const ev = pick.ev, run = pick.run;
  const kind = ev.kind === 'compact' && ev.mode === 'rewind' ? 'rewind' : ev.kind;
  const amount = ev.kind === 'cost' ? '\u2248+' + fmtCost(run.extra)
    : ev.kind !== 'model' && run.tokens ? (run.tokens > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(run.tokens)) : '';
  return '<span class="cx-ev-kind">' + kind + '</span>' +
    '<span class="cx-insp-t">' + escapeHtml(ctxEvLabel(ev)) + '</span>' +
    (run.n > 1 ? '<span class="cx-insp-n">\u00d7' + run.n + '</span>' : '') +
    '<span class="cx-insp-tok">' + amount + '</span>' + x;
}

let ctxInspChanged = false;
function renderCtxInsp() {
  const pick = ctxPick();
  const facets = ctxFacetsOf(pick);
  const facet = facets.indexOf(ctxFacet) !== -1 ? ctxFacet : 'content';
  const key = pick ? pick.key + '/' + facet : '';
  ctxInspChanged = key !== ctxInspLastKey;
  ctxInspLastKey = key;
  if (!pick || !ctxInspOpen) return '';
  let rail = '';
  for (const f of facets) {
    rail += '<button class="cx-facet' + (f === facet ? ' active' : '') + '" aria-pressed="' + (f === facet) + '" data-cxfacet="' + f + '" title="' + escapeHtml(CX_FACET_TIP[f]) + '">' + f + '</button>';
  }
  let body = '';
  try {
    if (facet === 'schema') body = ctxSchemaHtml(pick);
    else if (facet === 'origin') body = ctxOriginHtml(pick);
    else if (facet === 'wire') body = ctxWireHtml(pick.pairId);
    // The reader picked this to READ it: a leaf's or a record's own
    // fold opens. (The requests detail folds every tool to one line
    // because nothing there was picked; here the pick already
    // happened.) A group's ranked folds stay closed — fifteen open
    // tool results is a wall, not an answer.
    else if (pick.kind === 'node') body = pick.item ? ctxOpenTopFold(renderCtxPane(ctxLastFl)) : renderCtxPane(ctxLastFl);
    else if (pick.kind === 'rec') body = ctxOpenTopFold(renderTjDetail(pick.r, tjResults));
    else body = ctxEvContentHtml(pick);
  } catch (e) { body = brokenItem('inspector', pick.pairId || '', e); }
  return '<div class="cx-insp-h">' + ctxInspHead(pick) + '</div>' +
    '<div class="cx-insp-cols"><div class="cx-insp-rail">' + rail + '</div>' +
    '<div class="cx-insp-body" id="cx-insp-body">' + body + '</div></div>';
}

// Repaint the inspector alone — a pick, a facet switch or a close must
// not rebuild the overview under the reader's cursor. The body's
// scroll survives a same-pick repaint (a live pair) and resets when
// the pick or the facet changed.
function ctxRepaintInsp() {
  const el = document.getElementById('cx-insp');
  if (!el) return;
  const oldBody = document.getElementById('cx-insp-body');
  const top = oldBody ? oldBody.scrollTop : 0;
  const html = renderCtxInsp();
  if (!html) { el.hidden = true; el.innerHTML = ''; tipDetachedGuard(); return; }
  el.hidden = false;
  el.innerHTML = html;
  const body = document.getElementById('cx-insp-body');
  if (body && !ctxInspChanged) body.scrollTop = top;
  el.querySelectorAll('details[data-raw][open]').forEach(fillRaw);
  wireCtxInsp(el);
  tipDetachedGuard();
}
function wireCtxInsp(root) {
  root.querySelectorAll('[data-cxfacet]').forEach(b => b.addEventListener('click', () => {
    ctxFacet = b.dataset.cxfacet;
    ctxRepaintInsp();
  }));
  root.querySelectorAll('[data-cxinsp="close"]').forEach(b => b.addEventListener('click', () => {
    ctxInspOpen = false;
    ctxRepaintInsp();
  }));
  root.querySelectorAll('[data-cxev]').forEach(row => row.addEventListener('click', (e) => {
    // the row's wire link is its own control
    if (e.target && e.target.closest && e.target.closest('a')) return;
    const run = ctxEvRolled[+row.dataset.cxev];
    if (!run) return;
    ctxEvSel = { key: run.key, pairId: run.ev.pairId };
    ctxInspOpen = true;
    root.querySelectorAll('.cx-ev.sel').forEach(x => x.classList.remove('sel'));
    row.classList.add('sel');
    ctxRepaintInsp();
  }));
  root.querySelectorAll('[data-cxev]').forEach(row => row.addEventListener('keydown', (e) => {
    if (e.target !== row || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault(); e.stopPropagation(); row.click();
  }));
}

const ctxKv = (k, v) => '<div class="cx-kv"><span class="cx-kv-k">' + k + '</span><span class="cx-kv-v">' + v + '</span></div>';
const ctxNote = (s) => '<div class="cx-insp-note">' + s + '</div>';
// The first fold in a rendered block is the block's own (a tool call,
// a result, a thinking block); open it — the inner raw-input folds
// stay closed.
const ctxOpenTopFold = (html) => html.replace('<details class="fold ', '<details open class="fold ');
// A step named as a control: click pins it (the overview and the
// window deck jump there) — the same chip the pane's provenance uses.
function ctxStepChip(s) {
  if (!s) return '';
  const lbl = ctxOrdLbl(ctxAddr, s.pairId) || 'wire request';
  return '<span class="cx-since" role="button" tabindex="0" data-cxpin="' + escapeHtml(s.pairId) + '" data-tip="' +
    escapeHtml(lbl + (s.t ? ' \u00b7 ' + fmtDateTime(new Date(s.t * 1000)) : '') + '\n> click to pin that step') + '">' + escapeHtml(lbl) + '</span>';
}

// SCHEMA: the tool's declaration in the request that carried this call
// — name, description, input schema — and its standing cost: what it
// weighs in every request that carries it, ranked among that
// request's tools. The window deck's tools category is the same data
// seen by weight; this is the one tool, read.
function ctxSchemaHtml(pick) {
  const name = ctxPickTool(pick);
  const p = pick.pairId ? pairOf(pick.pairId) : null;
  if (!name || !p) return ctxNote('no carrying request loaded for this call');
  // Schemas ride every request of a thread, so a folded body's are in
  // the request that kept its history — same derivation as the graph.
  const body = ctxEffectiveBody(p, pairOf).body || {};
  const dialect = wireDialect(p) || 'anthropic';
  const tools = dialect === 'openai' ? openaiTools(body) : (Array.isArray(body.tools) ? body.tools : []);
  const tname = (t) => (t && (t.name || (t.function && t.function.name) || t.type)) || '';
  const t = tools.find(x => tname(x) === name);
  if (!t) {
    return ctxNote('<b>' + escapeHtml(name) + '</b> is not declared in this request\u2019s tools \u2014 a server-side tool, or a schema the harness had not loaded yet');
  }
  let rank = '';
  try {
    const env = ctxEnvelope(body, dialect);
    const ranked = env.tools.slice().sort((a, b) => b.tokens - a.tokens);
    const i = ranked.findIndex(x => x.name === name);
    if (i !== -1) {
      rank = ctxKv('weight', '<b>\u2248' + fmtCompact(ranked[i].tokens) + '</b> tokens in every request that carries it \u00b7 #' +
        (i + 1) + ' of ' + ranked.length + ' tools by weight');
    }
  } catch (e) { /* an unparseable envelope costs the line, never the facet */ }
  const desc = String(t.description || (t.function && t.function.description) || '');
  const schema = t.input_schema || t.parameters || (t.function && t.function.parameters) || null;
  return rank +
    (desc ? '<div class="cx-insp-desc">' + escapeHtml(desc.length > 4000 ? desc.slice(0, 4000) + '\u2026' : desc) + '</div>' : ctxNote('no description declared')) +
    preBlock(formatJson(schema || t));
}

// The one line that says this window is not this request's own bytes:
// the fold dropped them, so what is drawn came out of the request that
// kept the same history. Linked, because the reader may want to see it.
function ctxDerivedNote(s) {
  if (!s || !s.stub || !s.derived) return '';
  return ctxKv('derived from', '<a class="turn-wire" href="#/p/' + encodeURIComponent(s.derived) + '">the retained request \u2192</a>') +
    ctxNote('this request\u2019s body was folded off the page; its history is read from the request that re-sent it' +
      (s.stamped ? ', and the sums were measured before it went' : ''));
}

// ORIGIN: when the picked thing entered the window, and the CARRY —
// how many requests have re-sent it since, and what that weighs. For
// an icicle item the carry is exact: it is in the pinned step's window
// (content-verified), so it rode every request from its origin to the
// pin. For a stream record the count runs forward to the next
// compaction/rewind boundary and says so — the window was rewritten
// there, and whether the record survived is that step's own reading.
function ctxOriginHtml(pick) {
  const steps = ctxCurThread ? ctxData(ctxCurThread).tl.steps : [];
  let i0 = -1, tokens = 0, producedBy = null, toPid = null;
  if (pick.kind === 'rec') {
    const r = pick.r;
    tokens = r.tokens;
    const i = steps.findIndex(s => s.pairId === r.pairId);
    if (i === -1) return ctxNote('no captured request carried this record \u2014 it arrived inside a request body whose own request was not captured, or lives in a prior trace');
    // A reply and the calls it made ARE a step's output; they enter
    // the window with the NEXT request. A prompt, a result, an
    // injection entered with the request the record names.
    if (r.kind === 'assistant' || r.kind === 'tool') { producedBy = steps[i]; i0 = i + 1; }
    else i0 = i;
  } else {
    const o = ctxOriginOf(pick.hit);
    if (!o) return ctxNote('origin not on the wire for this item \u2014 an envelope row (system prompt, schemas) has no turn, and a turn that matches nothing in the spine is not guessed at');
    tokens = pick.hit.tokens;
    const i = steps.findIndex(s => s.pairId === o.pid);
    if (i === -1) return ctxNote('the carrying request is not in this thread\u2019s timeline');
    if (o.verb === 'from') { producedBy = steps[i]; i0 = i + 1; } else i0 = i;
    toPid = ctxGraphAt;
  }
  let h = '';
  // Where the window on screen came from, when it is not this
  // request's own bytes (the window deck reads a derived body).
  if (pick.kind === 'node') h += ctxDerivedNote(steps.find(x => x.pairId === pick.pairId));
  if (producedBy) h += ctxKv('produced by', ctxStepChip(producedBy) + (producedBy.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(producedBy.t * 1000)) + '</span>' : ''));
  if (i0 >= steps.length) return h + ctxNote('not re-sent yet \u2014 no request has followed it');
  const span = ctxCarrySpan(steps, steps[i0].pairId, toPid);
  if (!span) return h + ctxNote('the carrying request is not in this thread\u2019s timeline');
  h += ctxKv('entered', ctxStepChip(span.from) + (span.from.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(span.from.t * 1000)) + '</span>' : ''));
  const n = span.n;
  const until = toPid ? (span.to.pairId === span.from.pairId ? '' : ', through the pinned step')
    : span.boundary ? ', counted up to the \u2702 at ' + ctxStepChip(span.boundary) + ' \u2014 the window was ' +
      (span.boundary.mark === 'rewind' ? 'rewound' : span.boundary.mark === 'rewrite' ? 'rewritten' : 'compacted') + ' there; pin that step to see what it kept'
    : ' \u2014 still in the window at the thread\u2019s last request';
  h += ctxKv('carried by', '<b>' + n + ' request' + (n === 1 ? '' : 's') + '</b>' + until);
  h += ctxKv('re-sent', '<b>\u2248' + fmtCompact(tokens * n) + '</b> tokens of prompt over those requests (\u2248' + fmtCompact(tokens) + ' \u00d7 ' + n + ')');
  h += ctxNote('a carried prefix is mostly read from cache \u2014 the per-step cache share is in the margin. What the window holds is exact; the weight is chars/4');
  return h;
}

// WIRE: the request that carried the pick, in brief — the figures the
// request row shows, without leaving the page. The links are the way
// out: the turn in the sessions rail, the pair in the requests view.
function ctxWireHtml(pairId) {
  const p = pairId ? pairOf(pairId) : null;
  if (!p) return ctxNote('request not loaded');
  const ci = p._ci || (p._ci = extractCallInfo(p));
  const st = p.response ? p.response.status : 0;
  const failed = !p.response || st >= 400;
  const at = ctxOrdLbl(ctxAddr, pairId);
  let h = '';
  h += ctxKv('request', (at ? '<b>' + escapeHtml(at) + '</b> \u00b7 ' : '') + (p.request.timestamp ? fmtDateTime(new Date(p.request.timestamp * 1000)) : 'wire request'));
  h += ctxKv('model', '<b>' + escapeHtml(ci.model || (p.request.body && p.request.body.model) || '?') + '</b>' + pairEffortHtml(p));
  h += ctxKv('status', failed
    ? '<span style="color:var(--red)">' + (p.response ? st : 'no response') + '</span>' + (ci.error ? ' \u00b7 ' + escapeHtml(String(ci.error).slice(0, 200)) : '')
    : st + (ci.stopReason ? ' \u00b7 stop ' + escapeHtml(ci.stopReason) : '') + (p.response && p.response.truncated ? ' \u00b7 stream truncated' : ''));
  h += ctxKv('timing', (p.duration ? fmtMs(p.duration) : '\u2014') +
    (p.response && typeof p.response.firstTokenMs === 'number' ? ' \u00b7 ttft ' + fmtMs(p.response.firstTokenMs) : ''));
  const tin = (ci.input || 0) + (ci.cacheRead || 0) + (ci.cacheWrite || 0);
  if (tin) {
    h += ctxKv('prompt', '<b>' + fmtCompact(tin) + '</b> = ' + fmtCompact(ci.cacheRead || 0) + ' cache read \u00b7 ' +
      fmtCompact(ci.cacheWrite || 0) + ' cache write \u00b7 ' + fmtCompact(ci.input || 0) + ' input' +
      (ci.cachePct != null ? ' \u00b7 <b>' + ci.cachePct + '%</b> from cache' : ''));
  }
  if (ci.output) h += ctxKv('output', fmtCompact(ci.output) + (ci.thinking ? ' \u00b7 ' + fmtCompact(ci.thinking) + ' thinking' : ''));
  const sc = stepCost(p);
  if (sc && sc.total > 0) {
    h += ctxKv('\u2248cost', '<span class="cx-dt" data-tip="' +
      escapeHtml(costTitle(sc) + '\n---\n> every dollar is an estimate from catalog rates') + '"><b>' + fmtCost(sc.total) + '</b> this step \u00b7 hover for the split</span>');
  }
  h += ctxKv('open', ctxTurnLink({ pairId }, ctxAddr) +
    '<a class="turn-wire" href="#/p/' + encodeURIComponent(pairId) + '" title="open the captured pair in the requests view">wire \u2192</a>');
  return h;
}

// An event's content: the injected text itself, a compaction's
// before → after by category, a bump's cause and counterfactual, an
// envelope change's from → to. Everything here is the wire's.
function ctxEvContentHtml(pick) {
  const ev = pick.ev, run = pick.run;
  const p = ev.pairId ? pairOf(ev.pairId) : null;
  const steps = ctxCurThread ? ctxData(ctxCurThread).tl.steps : [];
  const i = steps.findIndex(s => s.pairId === ev.pairId);
  const s = i !== -1 ? steps[i] : null;
  let h = '';
  if (run.n > 1) {
    h += ctxNote(run.n + ' occurrences rolled into this row \u2014 the most recent is shown' +
      (run.t0 && run.t0 !== ev.t ? ' (' + fmtTime(new Date(run.t0 * 1000)) + ' \u2192 ' + fmtTime(new Date(ev.t * 1000)) + ')' : ''));
  }
  if (ev.kind === 'inject') {
    // the block: the carrying request's window, searched from its end
    // (the injection rode the turns this request appended)
    const win = p ? ctxWindowTurns(p, pairOf) : [];
    let blk = null;
    for (let ti = win.length - 1; ti >= 0 && !blk; ti--) {
      const turn = win[ti];
      if (!turn || turn.role === 'assistant') continue;
      for (const b of turn.blocks || []) {
        if (b && b.type === 'text' && ctxTextCat(b.text) === 'inject' && ctxInjectLabel(b.text) === ev.label) { blk = b; break; }
      }
    }
    h += ctxKv('at', ctxStepChip(s) + (ev.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(ev.t * 1000)) + '</span>' : ''));
    h += ctxKv('weight', '<b>\u2248' + fmtCompact(ev.tokens || 0) + '</b> tokens added to the window');
    h += blk ? renderBlock(blk, false)
      : ctxNote('the injected text is not in this request\u2019s window' +
        (s && s.stub ? (s.derived ? ' \u2014 its body was folded, and the retained request\u2019s copy does not carry it either'
          : ' \u2014 its body was folded and no retained request carries the history') : ''));
    return h;
  }
  if (ev.kind === 'compact') {
    let prev = null;
    for (let j = i - 1; j >= 0 && !prev; j--) if (steps[j].sums) prev = steps[j];
    h += ctxKv('at', ctxStepChip(s) + (ev.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(ev.t * 1000)) + '</span>' : ''));
    h += ctxKv('mode', '<b>' + (ev.mode === 'rewind' ? 'rewind' : ev.mode === 'rewrite' ? 'rewrite (continuation summary)' : 'fold') + '</b>' +
      (ev.fromTurns ? ' \u00b7 ' + ev.fromTurns + ' \u2192 ' + ev.toTurns + ' turns' : ''));
    h += ctxKv('prompt', ev.tokens ? '<b>' + (ev.tokens > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(ev.tokens)) + '</b> provider-reported, previous request \u2192 this one' : 'delta not anchored (one side reported no usage)');
    if (prev && s && s.sums) {
      h += '<div class="cx-insp-note">by category, estimated (\u2248 chars/4): before \u2192 after</div>';
      for (const c of CTX_CATS) {
        const a = prev.sums[c.id] || 0, b = s.sums[c.id] || 0, d = b - a;
        h += '<div class="cx-cmp"><span class="cx-cmp-l"><span class="cx-dot" style="--cx:' + c.color + '"></span>' + c.label + '</span>' +
          '<span class="cx-cmp-n">\u2248' + fmtCompact(a) + '</span><span class="cx-arrow">\u2192</span><span class="cx-cmp-n">\u2248' + fmtCompact(b) + '</span>' +
          '<span class="cx-cmp-d ' + (d < 0 ? 'cx-delta minus' : d > 0 ? 'cx-delta plus' : '') + '">' + (d ? (d > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(d)) : '\u00b7') + '</span></div>';
      }
    } else {
      h += ctxNote('composition unavailable on one side of the boundary (a folded stub, or the request failed) \u2014 the prompt delta above is anchored on the provider\u2019s counts');
    }
    return h;
  }
  if (ev.kind === 'cost') {
    h += ctxKv('at', ctxStepChip(s) + (ev.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(ev.t * 1000)) + '</span>' : ''));
    h += ctxKv('cause', '<b>' + escapeHtml(ctxBumpLabel(ev)) + '</b>');
    if (ev.cause === 'expired' && ev.gap != null) h += ctxKv('gap', fmtMs(ev.gap * 1000) + ' since the previous request ended \u00b7 its cache write had a ' + escapeHtml(String(ev.ttl || '')) + ' TTL');
    if (ev.cause === 'retry' && ev.prevStatus) h += ctxKv('previous', 'status ' + escapeHtml(String(ev.prevStatus)) + ' \u2014 it never banked its write');
    h += ctxKv('re-billed', '<b>' + fmtCompact(ev.tokens || 0) + '</b> tokens at input / cache-write rate that a warm cache would have read');
    h += ctxKv('over warm', '<b>\u2248' + fmtCost(ev.extra) + '</b> \u2014 what those tokens would have cost as cache reads, subtracted');
    if (ev.hitPct != null) h += ctxKv('cache hit', ev.hitPct + '% of this prompt came from cache');
    h += ctxNote('the cause is a wire fact; every dollar is an estimate from catalog rates');
    return h;
  }
  h += ctxKv('at', ctxStepChip(s) + (ev.t ? ' <span class="cx-insp-addr">' + fmtDateTime(new Date(ev.t * 1000)) + '</span>' : ''));
  if (ev.kind === 'model') {
    h += ctxKv('from', escapeHtml(ev.from || '?')) + ctxKv('to', escapeHtml(ev.to || '?')) +
      ctxNote('a model change invalidates the whole cached prefix \u2014 the next step re-bills it');
  } else if (ev.kind === 'tools') {
    h += ctxKv('tools', ev.from + ' \u2192 ' + ev.to + ' declared') +
      ctxKv('schemas', (ev.tokens > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(ev.tokens || 0)) + ' tokens (\u2248) in every request from here on');
  } else if (ev.kind === 'system') {
    h += ctxKv('system', (ev.tokens > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(ev.tokens || 0)) + ' tokens (\u2248) \u2014 the system prompt the harness sends changed');
  }
  return h;
}

// Browser fold state survives re-renders: category opens by cat id,
// item opens by "cat:index" (a live pair appends steps; the browsed
// step's items are stable for a picked pair).
const ctxOpenItems = {};
// Scrubbing the history chart walks a different request body per bar;
// a one-slot cache re-walked the SAME bodies on every pass back. Small
// LRU instead — the walk is an index over blocks already in memory, so
// a handful of them is cheap, and the thrash is gone.
const ctxGraphCache = new Map();
const CTX_GRAPH_KEEP = 12;
let ctxGraphAt = null;   // pairId the graph pane currently shows
// Provenance for the pane rows: the current thread's spine with its
// turn sigs (computed once per spine length) and the graph pair's
// window turns (one slot — the pane renders many rows against one
// window). ctxCurThread lets the provenance link re-render the view.
let ctxSince = null;
let ctxCurThread = null;
// "since turn 04 · step 2": the request that first carried this row's
// turn into the window (semantica's provenance trail, cctrace-style:
// an origin is a wire request). Content-verified against the spine
// (ctxOriginTurn). A user-role turn — the prompt, a tool result, an
// injection — entered with the NEXT request, whose reply is the step
// named ("since"); an assistant turn IS a step's reply ("from").
// Envelope rows (system, schemas) have no turn and say nothing.
function ctxSinceHtml(node) {
  const o = ctxOriginOf(node);
  if (!o) return '';
  return '<span class="cx-since" role="button" tabindex="0" data-cxpin="' + escapeHtml(o.pid) + '" data-tip="' +
    escapeHtml((o.verb === 'from' ? 'the reply of ' : 'in the window since ') + o.lbl + ' \u2014 the request that first carried it') +
    '\n> click to pin that step">' + o.verb + ' ' + escapeHtml(o.lbl) + '</span>';
}
// The resolution behind that chip, shared with the inspector's origin
// facet: { pid, verb, lbl } — the carrying request, "since" (a turn
// that entered with it) or "from" (a reply that IS its step), and
// the turn address — or null when the wire does not say.
function ctxOriginOf(node) {
  const c = ctxSince;
  if (!c || !ctxGraphAt) return null;
  let n = node;
  while (n && !n.item && n.kids && n.kids.length) n = n.kids[0];
  const it = n && n.item;
  if (!it || it.ti == null || it.ti < 0) return null;
  if (c.winPair !== ctxGraphAt) {
    const p = pairOf(ctxGraphAt);
    c.win = p ? ctxWindowTurns(p, pairOf) : [];
    c.winPair = ctxGraphAt;
    // Where this request's window ENDS in the spine: the reply it
    // produced (anchors the content match — see ctxOriginTurn).
    let end = c.spine.length;
    for (let i = 0; i < c.spine.length; i++) { const tt = c.spine[i]; if (tt && tt.role === 'assistant' && tt.pairId === ctxGraphAt) { end = i; break; } }
    c.winEnd = end;
  }
  const vi = ctxOriginTurn(c.spine, c.win, it.ti, c.sigs, c.winEnd);
  if (vi < 0) return null;
  const origin = c.spine[vi];
  let pid = null;
  if (origin.role === 'assistant') {
    // A reply is its own step — an unattributed one names nothing
    // rather than borrowing the next step's address.
    if (origin.pairId && c.addr[origin.pairId]) pid = origin.pairId;
  } else {
    for (let i = vi; i < c.spine.length && !pid; i++) {
      const tt = c.spine[i];
      if (tt && tt.role === 'assistant' && tt.pairId && c.addr[tt.pairId]) pid = tt.pairId;
    }
  }
  if (!pid) return null;
  const lbl = ctxOrdLbl(c.addr, pid);
  if (!lbl) return null;
  const verb = c.spine[vi].role === 'assistant' ? 'from' : 'since';
  return { pid, verb, lbl };
}
// ---- loading one folded body back from disk ----
// The last resort of the Context view: a fold whose history no
// retained request carries (the budget dropped it before a successor
// named a keeper). The bytes were never destroyed — the trace on disk
// has them — so the panel offers one fetch. Exactly ONE such body is
// held at a time (docs/live-resources.md): loading the next one puts
// the previous stub back, so reading a session can never re-inflate it.
let ctxLoaded = null; // { id, stub } — the body on loan, and what it replaced
// Only where a body can actually come back: a /view/<run-id> page
// (the route streams the trace for one pair) or a live capture (its
// server reads its own .jsonl). A view server holds the rendered
// trace and nothing else, and a file:// snapshot has no server at
// all — neither is offered an action that would fail.
function ctxCanLoad() { return !!VIEW_RUN || (!IS_SNAPSHOT && !IS_VIEW && !IS_TAIL); }
function ctxDropMemos(id) {
  const p = pairOf(id);
  if (p) { delete p._ctxc; delete p._ctxBody; }
  ctxGraphCache.delete(id);
  ctxTlCache.clear();
}
function ctxReleaseLoaded() {
  if (!ctxLoaded) return;
  const p = pairOf(ctxLoaded.id);
  if (p) p.request.body = ctxLoaded.stub;
  ctxDropMemos(ctxLoaded.id);
  ctxLoaded = null;
}
async function ctxLoadBody(id, el) {
  const p = pairOf(id);
  if (!p || !ctxCanLoad() || el.dataset.busy) return;
  el.dataset.busy = '1';
  el.textContent = 'loading\u2026';
  try {
    const res = await fetch(VIEW_RUN ? '/view/' + encodeURIComponent(VIEW_RUN) + '/pair/' + encodeURIComponent(id) : '/api/pair/' + encodeURIComponent(id));
    if (!res.ok) throw new Error(String(res.status));
    const full = await res.json();
    const body = full && full.request && full.request.body;
    if (!body || body._cctrace_stub) throw new Error('original body unavailable');
    ctxReleaseLoaded();
    ctxLoaded = { id, stub: p.request.body };
    p.request.body = body;
    ctxDropMemos(id);
    if (ctxCurThread) renderContextView(ctxCurThread);
  } catch (err) {
    delete el.dataset.busy;
    el.textContent = 'could not load \u2014 retry';
  }
}

function ctxGraphOf(pairId) {
  let g = ctxGraphCache.get(pairId);
  if (g === undefined) {
    const p = pairOf(pairId);
    g = p ? contextGraph(p, pairOf) : null;
    ctxGraphCache.set(pairId, g);
    while (ctxGraphCache.size > CTX_GRAPH_KEEP) ctxGraphCache.delete(ctxGraphCache.keys().next().value);
  }
  return g;
}

// The step the browser (and the detail strip) shows when nothing is
// hovered: the pinned bar, else the newest non-failed step.
function ctxFocusStep(steps) {
  if (ctxPinned) { for (const s of steps) if (s.pairId === ctxPinned) return s; }
  for (let i = steps.length - 1; i >= 0; i--) if (!steps[i].failed) return steps[i];
  return steps[steps.length - 1] || null;
}

// ---- the margin: the balance, then the ledger ----
// The sheet's totals, re-reconciled on every scrub, in a column that
// never scrolls away. The window this thread is measured against —
// set by renderContextView, read here so a hover repaint doesn't have
// to re-resolve it.
let ctxWin = 0;

// The reconciliation: what chars/4 is worth against the number the
// provider actually billed. This is the check the sheet owes — on
// code-heavy bodies the estimate reads well under, and saying so is
// the honest form of showing both numbers.
function ctxReconLine(s) {
  if (!s) return '';
  // A folded body with nothing to read it from is the only case that
  // still has no estimate to reconcile.
  if (s.stub && !s.sums) return 'Request body folded; reported usage retained.';
  if (s.unresolved && !s.sums) return 'Window not on this page: the message thread it continues is incomplete here; reported usage retained.';
  const fold = ctxFoldNote(s);
  if (s.actualIn == null) {
    return (s.failed ? 'request <b>failed</b> \u2014 the bar shows what was sent, never answered'
      : 'no usage reported \u2014 the bar is the estimate alone') + fold;
  }
  if (!s.est) return '';
  const d = (s.est - s.actualIn) / s.actualIn * 100;
  const est = '\u2248' + fmtCompact(s.est) + ' estimated \u00b7 chars/4 ';
  if (Math.abs(d) < 2) return est + '<b>matches</b> the bill' + fold;
  return est + 'reads <b>' + Math.abs(Math.round(d)) + '% ' + (d < 0 ? 'under' : 'over') + '</b>' + fold;
}

function renderCtxMargin(s, addr) {
  if (!s) return '<div class="cx-note">nothing to reconcile yet</div>';
  const at = ctxOrdLbl(addr, s.pairId);
  const total = ctxStepTotal(s);
  const pctWin = ctxWin ? Math.min(100, (total / ctxWin) * 100) : 0;
  // The headline is the provider's number when the wire reported one;
  // the estimate only when it is all we have, and then it wears the
  // ≈ that says so.
  const known = s.actualIn != null;
  let h = '<div class="cx-mblock"><div class="cx-bal">' +
    '<span class="cx-bal-n">' + (known ? '' : '\u2248') + fmtCompact(total) +
    '<span class="cx-bal-u">' + (known ? 'prompt tokens' : 'estimated') + '</span></span>' +
    '<span class="cx-bal-d">' + escapeHtml((at || 'wire request') + (s.model ? ' \u00b7 ' + shortModel(s.model) : '')) + (s.model ? pairEffortHtml(pairOf(s.pairId)) : '') + '</span>';
  // the bar: six segments against the window when we know it, against
  // themselves when we do not — never a made-up denominator
  const segW = ctxWin ? pctWin : 100;
  let segs = '';
  if (s.sums && s.est) {
    for (const c of CTX_CATS) {
      const v = s.sums[c.id];
      if (!v) continue;
      segs += '<span class="cx-seg" style="width:' + ((v / s.est) * segW).toFixed(2) + '%;background:' + c.color + '"></span>';
    }
  } else segs = '<span class="cx-seg" style="width:' + segW.toFixed(2) + '%;background:var(--border)"></span>';
  h += '<div class="cx-bar">' + segs + '</div>' +
    '<div class="cx-bal-foot">' +
    (ctxWin ? '<span class="cx-bal-pct">' + Math.round(pctWin) + '% of context used</span>' : '<span class="cx-bal-pct">window unknown</span>') +
    (ctxWin ? '<span class="cx-bal-win">of ' + fmtCompact(ctxWin) + '</span>' : '') +
    '</div>';
  const recon = ctxReconLine(s);
  if (recon) h += '<div class="cx-recon">' + recon + '</div>';
  h += '</div></div>';

  // ---- the ledger: six lines, each one a zoom into the graph ----
  if (s.sums && s.est) {
    h += '<div class="cx-mblock"><div class="cx-mlabel">composition<span class="cx-mlabel-r">estimated tokens</span></div>';
    for (const c of CTX_CATS) {
      const v = s.sums[c.id];
      const pct = (v / s.est) * 100;
      const tip = c.label + '\n\u2248' + fmtCompact(v) + ' \u00b7 ' + (pct >= 0.5 ? Math.round(pct) + '%' : '<1%') + ' of this request' +
        '\n---\n> click to zoom the graph to this category';
      h += '<a class="cx-crow' + (ctxFocusKey === 'c:' + c.id ? ' sel' : '') + '" href="#"' +
        ' data-cxnode="c:' + c.id + '" data-cxkids="' + (v ? 1 : 0) + '" data-tip="' + escapeHtml(tip) + '">' +
        '<span class="cx-crow-label"><span class="cx-dot" style="--cx:' + c.color + '"></span><span>' + c.label + '</span></span>' +
        '<span class="cx-track"><span class="cx-fill" style="--cx:' + c.color + ';width:' + Math.min(100, pct).toFixed(1) + '%"></span></span>' +
        '<span class="cx-crow-n">\u2248' + fmtCompact(v) + '</span>' +
        '<span class="cx-crow-pct">' + (pct >= 0.5 ? Math.round(pct) + '%' : v ? '&lt;1%' : '0%') + '</span></a>';
    }
    h += '</div>';
  }

  // ---- this step: the reference line, and the way out to the wire ----
  // What it cost leads, because that is the reading this block gained:
  // the bill and the share of it the cache carried, in one line. The
  // cache share is stated HERE and nowhere else in the block — an
  // unpriced step keeps the bare chip instead.
  const sc = stepCost(pairOf(s.pairId));
  const cachePct = s.cacheRead > 0 && s.actualIn ? Math.round((s.cacheRead / s.actualIn) * 100) : null;
  const costLine = sc && sc.total > 0
    ? '<span class="cx-dt" data-tip="' + escapeHtml(costTitle(sc) + '\n---\n> every dollar is an estimate from catalog rates') + '">' +
      '\u2248' + fmtCost(sc.total) + ' this step' +
      (cachePct != null ? ' \u00b7 ' + cachePct + '% from cache' : s.actualIn != null ? ' \u00b7 cold, nothing from cache' : '') +
      '</span>'
    : '';
  h += '<div class="cx-mblock"><div class="cx-mlabel">this step</div>' +
    '<div class="cx-dhead">' + costLine +
    (s.t ? '<span>' + fmtTime(new Date(s.t * 1000)) + '</span>' : '') +
    (s.actualIn != null ? '<span>output ' + fmtCompact(s.out) + '</span>' : '') +
    (costLine ? ''
      : cachePct != null ? '<span class="ok">' + cachePct + '% cached</span>'
      : s.actualIn != null ? '<span class="warn">cold \u2014 no cache read</span>' : '') +
    ctxTurnLink(s, addr) +
    '<a class="turn-wire" href="#/p/' + encodeURIComponent(s.pairId) + '">wire \u2192</a>' +
    '</div></div>';

  // top tool schemas: where the tools budget goes, in the margin
  // because it is a standing cost, not an event
  const fp = pairOf(s.pairId);
  const fb = fp ? ctxEffectiveBody(fp, pairOf).body : null;
  if (fb) {
    try {
      const env = ctxEnvelope(fb, wireDialect(fp) || 'anthropic');
      const ranked = env.tools.slice().sort((a, b) => b.tokens - a.tokens).slice(0, 5);
      if (ranked.length) {
        h += '<div class="cx-mblock"><div class="cx-mlabel">heaviest tool schemas<span class="cx-mlabel-r">of ' + env.tools.length + '</span></div>' +
          '<div class="cx-topt">' + ranked.map(x => escapeHtml(x.name) + ' <b>\u2248' + fmtCompact(x.tokens) + '</b>').join('<br>') + '</div></div>';
      }
    } catch (e) { /* an unparseable envelope costs the block, never the page */ }
  }
  return h;
}

// The events deck's filter chips live in the deck bar, beside the mode
// buttons — the same place every other deck's controls sit.
function ctxEventChips(events) {
  const kinds = {};
  for (const ev of events) kinds[ev.kind] = (kinds[ev.kind] || 0) + 1;
  let chips = '<button class="cx-fchip' + (ctxEvFilter === 'all' ? ' active' : '') + '" data-evf="all">all ' + events.length + '</button>';
  for (const k of ['inject', 'compact', 'cost', 'model', 'tools', 'system']) {
    if (!kinds[k]) continue;
    chips += '<button class="cx-fchip' + (ctxEvFilter === k ? ' active' : '') + '" data-evf="' + k + '">' + k + ' ' + kinds[k] + '</button>';
  }
  return chips;
}

// An event's glyph and its one-line label — shared by the events rows
// and the inspector's head, so a picked event is named the same way
// in both places.
const CX_EV_GLYPH = { inject: '+', compact: '\u2702', model: '\u21c4', tools: '\u00b1', system: '\u00b1', cost: '$' };
function ctxEvLabel(ev) {
  if (ev.kind === 'inject') return ev.label || 'context';
  if (ev.kind === 'compact') {
    return (ev.mode === 'rewind' ? 'history rewound' : ev.mode === 'rewrite' ? 'context rewritten (continuation summary)' : 'context compacted') +
      (ev.fromTurns ? ' \u00b7 ' + ev.fromTurns + ' \u2192 ' + ev.toTurns + ' turns' : '');
  }
  if (ev.kind === 'model') return shortModel(ev.from) + ' \u2192 ' + shortModel(ev.to);
  if (ev.kind === 'tools') return 'tool schemas \u00b7 ' + ev.from + ' \u2192 ' + ev.to + ' tools';
  if (ev.kind === 'system') return 'system prompt changed';
  if (ev.kind === 'cost') return ctxBumpLabel(ev);
  return ev.kind;
}

function renderCtxEvents(events, addr) {
  const list = events.filter(ev => ctxEvFilter === 'all' || ev.kind === ctxEvFilter);
  // Newest first — the question is "what just changed my window".
  // A recurring injector (the per-step token-budget banner fires on
  // EVERY step) would otherwise bury the events that only happened
  // once. Adjacent runs of the same kind+label collapse into one row:
  // ×N, the summed delta, the span. Chronology survives, because a
  // genuinely different event between two occurrences breaks the run.
  const rolled = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i];
    const key = ev.kind + '|' + (ev.label || '') + '|' + (ev.mode || '') + '|' + (ev.cause || '');
    const top = rolled[rolled.length - 1];
    if (top && top.key === key) {
      top.n++;
      top.tokens += ev.tokens || 0;
      top.extra += ev.extra || 0;
      top.t0 = ev.t;
      continue;
    }
    rolled.push({ key, ev, n: 1, tokens: ev.tokens || 0, extra: ev.extra || 0, t0: ev.t });
  }
  ctxEvRolled = rolled; // the inspector resolves a picked row against this
  let rows = '';
  const CAP = 200;
  for (let n = 0; n < rolled.length && n < CAP; n++) {
    const run = rolled[n];
    const ev = run.ev;
    const glyph = CX_EV_GLYPH[ev.kind] || '+';
    const label = ctxEvLabel(ev);
    // A cost bump: the same row grammar, but the delta slot carries
    // DOLLARS — what the step paid over a warm cache, which is the
    // thing the reader is hunting. The cause is a wire fact; the
    // amount is an estimate and says so on hover.
    const delta = ev.kind === 'model' || ev.kind === 'cost' ? 0 : run.tokens;
    const at = ctxOrdLbl(addr, ev.pairId);
    const money = ev.kind === 'cost'
      ? '<span class="cx-delta plus">\u2248+' + fmtCost(run.extra) + '</span>'
      : '';
    const tip = (ev.kind === 'cost'
      ? label + '\n' + run.tokens.toLocaleString() +
        ' tokens re-billed at input/write rate that a warm cache would have read; \u2248' +
        fmtCost(run.extra) + ' is the difference' +
        (ev.hitPct != null ? '\n' + ev.hitPct + '% of this prompt came from cache' : '')
      : label) + (run.n > 1
      ? '\n' + run.n + ' occurrences, most recent shown' +
        (run.t0 && run.t0 !== ev.t ? '\n' + fmtTime(new Date(run.t0 * 1000)) + ' \u2192 ' + fmtTime(new Date(ev.t * 1000)) : '') +
        (run.tokens ? '\n' + fmtCompact(Math.abs(run.tokens)) + ' tokens in total' : '')
      : '');
    // The delta rides WITH the label: it is what this event did to the
    // window (content), not how it travelled (transport). ×N, the
    // turn address and the clock hold the right edge — ui.md's row
    // grammar. A delta parked 800px from its own label is a saccade,
    // not a column.
    // The row is a PICK: it opens the event in the inspector (the
    // injected text, a compaction's before/after, a bump's cause).
    const picked = ctxEvSel && ctxEvSel.key === run.key && ctxEvSel.pairId === ev.pairId;
    rows += '<div class="cx-ev' + (picked ? ' sel' : '') + '" role="button" tabindex="0" data-cxev="' + n + '">' +
      '<span class="cx-ev-glyph">' + glyph + '</span>' +
      '<span class="cx-ev-kind">' + (ev.kind === 'compact' && ev.mode === 'rewind' ? 'rewind' : ev.kind) + '</span>' +
      '<span class="cx-ev-label" data-tip="' + escapeHtml(tip) + '">' + escapeHtml(label) + '</span>' +
      (money ? money
        : delta ? '<span class="cx-delta ' + (delta > 0 ? 'plus' : 'minus') + '">' + (delta > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(delta)) + '</span>'
        : '<span class="cx-delta"></span>') +
      '<span class="cx-ev-gap"></span>' +
      (run.n > 1 ? '<span class="cx-ev-n">\u00d7' + run.n + '</span>' : '') +
      '<span class="cx-ev-at"><a href="#/p/' + encodeURIComponent(ev.pairId) + '" title="open the wire request">' + escapeHtml(at || 'wire') + '</a></span>' +
      (ev.t ? '<span class="cx-ev-time">' + fmtTime(new Date(ev.t * 1000)) + '</span>' : '') +
      '</div>';
  }
  if (!rows) rows = '<div class="cx-more">no context events' + (ctxEvFilter !== 'all' ? ' of this kind' : '') + (ctxRange ? ' in this range' : '') + '</div>';
  if (rolled.length > CAP) rows += '<div class="cx-more">+' + (rolled.length - CAP) + ' older rows not shown</div>';
  return rows;
}

function ctxItemBody(it) {
  if (it.kind === 'tool') {
    const d = it.b && it.b.description ? '<div class="block-note">' + escapeHtml(String(it.b.description).slice(0, 600)) + '</div>' : '';
    return d + preBlock(formatJson(it.b));
  }
  try { return renderBlock(it.b, false); } catch (e) { return brokenItem('context item', '', e); }
}

// ---- the context graph ----
// The assembled window as a weighted tree: category -> group -> item,
// every node bar drawn on ONE scale (share of this request), so the
// nesting sums visually and "what is eating my context" is a scan.
// (This was the "context browser"; it never browsed anything — it
// decomposes a single request, and the shape IS the answer.)
// Returns an HTML fragment, not text: "<1%" written raw would parse
// as the start of a tag (the fragment checker caught exactly that).
function ctxPctStr(tokens, est) {
  if (!est) return '';
  const p = (tokens / est) * 100;
  return p >= 0.5 ? Math.round(p) + '%' : tokens ? '&lt;1%' : '0%';
}

// Depth tints: each level fades toward the surface, so the hierarchy
// reads without a second hue. Capped at a TINT (never the raw data
// color) because these nodes carry text and var(--text) has to stay
// legible on them in both themes — full saturation stays the
// composition bar's job, which carries no text. The full-strength hue
// is still stated, as a 2px left edge on every node.
const CX_TINT = [62, 62, 44, 28];
function ctxNodeBg(color, depth) {
  if (!color) return 'var(--bg-surface)';
  return 'color-mix(in srgb, ' + color + ' ' + (CX_TINT[depth] || 28) + '%, var(--bg-surface))';
}

function ctxFlameTip(n) {
  const bits = [n.label];
  if (n.tail) {
    bits.push(n.tail + ' nodes too thin to draw \u2014 \u2248' + fmtCompact(n.tokens) + ' between them');
    bits.push('they are counted here, never dropped');
    return bits.join('\n');
  }
  bits.push('\u2248' + fmtCompact(n.tokens) + ' \u00b7 ' + ctxPctStr(n.tokens, ctxFlameTotal) + ' of this request');
  if (n.n > 1) bits.push(n.n + ' items');
  if (n.err) bits.push(n.err + ' returned is_error');
  bits.push('---');
  bits.push(n.root ? '> the whole of what you are looking at'
    : n.hasKids ? '> click to zoom in' : '> click to open it in the inspector');
  return bits.join('\n');
}

// ---- the context graph ----
// An ICICLE: rows top-down, width = tokens, every child inside its
// parent's span. The flame-graph idiom, because "what is eating my
// context window" IS a profiling question and this audience reads
// profiles natively. Row 1 is the six categories in CTX_CATS order —
// the same six the composition bar above shows, in the same order and
// the same hues: the graph IS that bar growing downward into its
// parts, which is why it belongs to this page and not to a chart
// library. Click a node to zoom, the breadcrumb to come back, a leaf
// to open its exact bytes underneath.
let ctxFlameTotal = 0;
// What the graph pane currently shows, so zoom/select can repaint it
// in place without going back through the whole view render.
let ctxLast = { step: null, addr: null };
function renderCtxGraph(s, addr) {
  ctxLastFl = null;
  ctxGraphAt = s ? s.pairId : null;
  ctxLast = { step: s, addr };
  if (!s) return '<div class="cx-note">nothing to open yet</div>';
  const g = ctxGraphOf(s.pairId);
  // A folded body is drawn from the request that kept its history; the
  // panel below is only for a fold nothing on this page can read —
  // no keeper loaded, or a body the budget dropped without one. Then
  // the bytes are still on disk, one fetch away (ctxLoadBody).
  if ((!g || !g.est) && s.stub) {
    const p = pairOf(s.pairId);
    const kept = p && p.request.body && p.request.body.keptPairId;
    return '<div class="cx-unavailable"><span>' + UI_ICONS.fileText + ' Request body folded</span>' +
      (s.sums ? '<p>Its sums were measured before the bytes went; drawing the window item by item needs them back. Reported tokens, timing, and cost are kept.</p>'
        : '<p>No retained request carries this history, so composition cannot be derived. Reported tokens, timing, and cost are kept.</p>') +
      (ctxCanLoad() ? '<a href="#" data-cxload="' + escapeHtml(s.pairId) + '">Load the recorded body ' + UI_ICONS.arrowRight + '</a>' : '') +
      '<a href="#/p/' + encodeURIComponent(s.pairId) + '">Inspect request ' + UI_ICONS.arrowRight + '</a>' +
      (kept ? '<a href="#/p/' + encodeURIComponent(kept) + '">Retained history ' + UI_ICONS.arrowRight + '</a>' : '') + '</div>';
  }
  // A message-thread continue carries only what is new since the
  // response it names; its window is that chain. When a link of the
  // chain is not on this page, say so — never draw the delta as the
  // window. Folded links still kept their sums (the margin has them).
  if ((!g || !g.est) && s.unresolved) {
    return '<div class="cx-unavailable"><span>' + UI_ICONS.fileText + ' Window not on this page</span>' +
      '<p>This request continues a message thread: it carries only the messages added since the response it names. ' +
      (s.sums ? 'Request bodies of that chain were folded off this page, so the window cannot be drawn item by item; its sums were added up from what each step carried.'
        : 'Part of that chain is not on this page, so the window cannot be rebuilt.') +
      ' Reported tokens, timing, and cost are kept.</p>' +
      '<a href="#/p/' + encodeURIComponent(s.pairId) + '">Inspect request ' + UI_ICONS.arrowRight + '</a></div>';
  }
  if (!g || !g.est) return '<div class="cx-note">request not loaded</div>';
  ctxFlameTotal = g.est;
  // No head here. The margin beside this chart already names the step,
  // its estimate, its billed prompt and both links — a second copy is
  // the third-rendering habit this layout exists to break.
  let h = '';

  const fl = ctxFlameLayout(g, { sort: ctxSort, focus: ctxFocusKey });
  // A focus key that no longer resolves (the picked step changed) fell
  // back to the root — say so by dropping the stale key, so the next
  // click starts from where the reader actually is.
  if (ctxFocusKey && fl.focus.key !== ctxFocusKey) ctxFocusKey = '';
  // Resolve the selection BEFORE drawing, so the selected node wears its
  // outline on the first paint. A key from another step (scrubbing the
  // history chart) falls back to the heaviest group — the section opens
  // ON the answer instead of asking the reader to go find it.
  if (!ctxSelKey || !ctxFlameFind(fl.root, ctxSelKey)) ctxSelKey = ctxFlameDefault(g);
  // breadcrumb: the zoom's way home, one clickable segment per level
  let crumbs = '';
  for (let i = 0; i < fl.path.length; i++) {
    const p = fl.path[i];
    crumbs += (i ? '<span class="cx-crumb-sep">\u203a</span>' : '') +
      (i === fl.path.length - 1
        ? '<span class="cx-crumb cur">' + escapeHtml(p.label) + '</span>'
        : '<a class="cx-crumb" href="#" data-cxzoom="' + escapeHtml(p.key) + '">' + escapeHtml(p.label) + '</a>');
  }
  // Only when zoomed: at the root the crumb is one unclickable word
  // that row 0 of the graph already says.
  if (fl.path.length > 1) {
    h += '<div class="cx-crumbs">' + crumbs +
      '<span class="cx-crumb-hint">zoomed \u2014 percentages stay against the whole request</span></div>';
  }

  let flame = '';
  for (let r = 0; r < fl.rows.length; r++) {
    let cells = '';
    for (const n of fl.rows[r]) {
      const sel = n.key === ctxSelKey;
      cells += '<span class="cx-fn' + (sel ? ' sel' : '') + (n.tail ? ' tailn' : '') + (n.err && !n.hasKids ? ' errn' : '') + '"' +
        ' style="left:' + n.x.toFixed(3) + '%;width:' + n.w.toFixed(3) + '%;' +
        'background:' + ctxNodeBg(n.color, r === 0 ? 1 : r) +
        (n.color ? ';box-shadow:inset 2px 0 0 ' + n.color + ',inset -1px 0 0 var(--bg)' : '') + '"' +
        // Keyboard reaches the nodes that can say what they are; the
        // slivers are reached by zooming their parent, which is what
        // zoom is for. 75 labelled tab stops beats 400 unlabelled ones.
        (n.tail ? '' : ' data-cxnode="' + escapeHtml(n.key) + '" data-cxkids="' + (n.hasKids ? 1 : 0) + '"' +
          (n.lbl ? ' tabindex="0" role="button"' : '')) +
        ' data-tip="' + escapeHtml(ctxFlameTip(r === 0 ? { ...n, root: 1 } : n)) + '">' +
        (n.lbl ? '<span class="cx-fn-l">' + escapeHtml(n.label) + '</span>' +
          // Metrics drop before the label does: a node clipped to "F"
          // says nothing, and the hover carries every number anyway.
          (n.n > 1 && !n.tail && n.w >= 14 ? '<span class="cx-fn-n">\u00d7' + n.n + '</span>' : '') +
          (n.w >= 10 ? '<span class="cx-fn-t">\u2248' + fmtCompact(n.tokens) + '</span>' : '') : '') +
        '</span>';
    }
    flame += '<div class="cx-frow" style="z-index:' + (9 - r) + '">' + cells + '</div>';
  }
  h += '<div class="cx-flame">' + flame + '</div>';
  const ranked = (fl.focus.kids || []).slice().sort((a, b) => ctxSort === 'order' ? 0 : b.tokens - a.tokens);
  if (ranked.length) {
    h += '<div class="cx-node-list"><div class="cx-node-list-head"><span>Contents</span><span>Estimated tokens</span></div>';
    for (const node of ranked.slice(0, 100)) {
      h += '<button class="cx-node-row" data-cxnode="' + escapeHtml(node.key) + '" data-cxkids="' + ((node.kids || []).length ? '1' : '0') + '" title="' + escapeHtml(node.label) + '">' +
        '<span class="cx-dot" style="--cx:' + (node.color || 'var(--text-faint)') + '"></span>' +
        '<span class="cx-node-label">' + escapeHtml(node.label) + '</span>' +
        '<span class="cx-node-count">' + (node.n > 1 ? node.n + ' items' : '') + '</span>' +
        '<span class="cx-node-amount">\u2248' + fmtCompact(node.tokens) + '</span>' + UI_ICONS.arrowRight + '</button>';
    }
    h += '</div>';
  }
  // The picked node opens in the INSPECTOR beside the graph, not under
  // it — the layout is kept so the inspector can resolve the pick.
  ctxLastFl = fl;
  return h;
}

// The picked node, opened — the inspector's content facet on the
// window deck. A leaf gives its exact bytes; a group gives its items
// as folds; a container gives its children ranked, each one click
// from a zoom. Selection defaults to the heaviest group, so the panel
// opens ON the answer instead of asking the reader to go find it.
// The inspector's head already names the node, its count and its
// weight, so this is the body alone.
function renderCtxPane(fl) {
  const path = fl && ctxSelKey ? ctxFlameFind(fl.root, ctxSelKey) : null;
  const hit = path && path[path.length - 1];
  if (!hit) return '<div class="cx-note">pick a node in the graph to open it</div>';
  const head = '';
  // a leaf: its exact bytes, already open — that is what was asked for
  if (hit.item) {
    let body = '';
    try { body = ctxItemBody(hit.item); } catch (e) { body = brokenItem('context item', '', e); }
    return '<div class="cx-pane-body">' + body + '</div>';
  }
  const kids = hit.kids || [];
  if (!kids.length) return '<div class="cx-note">nothing under this node</div>';
  // a group: its items as lazy folds (a category: its groups, ranked)
  if (kids[0].item || !(kids[0].kids || []).length) {
    // The graph is the answer; the pane is the drill-down. Dumping 177
    // rows under a 72px chart would put the flat list back, so: the
    // heaviest handful, said out loud, and every other node is one
    // click away IN the graph.
    const CAP = 15;
    const ranked = kids.slice().sort((a, b) => b.tokens - a.tokens);
    // Shed what the pane head already says: under a group called
    // "Bash", 15 rows of "tool_result | Bash -> ..." is one fact
    // repeated 30 times. The kind column survives only where it
    // VARIES (an assistant turn mixes text/thinking/tool_use).
    const kinds = {};
    for (const k of kids) kinds[(k.item && k.item.kind) || 'item'] = 1;
    const showKind = Object.keys(kinds).length > 1;
    let rows = '';
    for (let i = 0; i < ranked.length && i < CAP; i++) {
      const k = ranked[i];
      const open = ctxOpenItems[k.key];
      const lbl = k.label;
      rows += '<details class="fold cx-item' + (k.err ? ' cx-item-err' : '') + '"' + (open ? ' open' : '') +
        ' data-cxitem="' + escapeHtml(k.key) + '">' +
        '<summary>' + (showKind ? '<span class="fold-title">' + escapeHtml((k.item && k.item.kind) || 'item') + '</span>' : '') +
        '<span class="fold-hint">' + escapeHtml(lbl) + '</span>' +
        '<span class="cx-item-n">\u2248' + fmtCompact(k.tokens) + '</span>' +
        '<span class="cx-prow-gap"></span>' + ctxSinceHtml(k) +
        '</summary><div class="fold-body" data-cxlazy="1"></div></details>';
    }
    if (ranked.length > CAP) rows += '<div class="cx-more">the ' + CAP + ' heaviest of ' + ranked.length +
      ' \u2014 pick any node in the graph to open it</div>';
    return head + rows;
  }
  let rows = '';
  const ranked = kids.slice().sort((a, b) => b.tokens - a.tokens);
  for (const k of ranked.slice(0, 40)) {
    rows += '<a class="cx-prow" href="#" data-cxzoom="' + escapeHtml(k.key) + '">' +
      '<span class="cx-prow-l">' + escapeHtml(k.label) + '</span>' +
      (k.n > 1 ? '<span class="cx-fn-n">×' + k.n + '</span>' : '') +
      '<span class="cx-wt"><span class="cx-wf" style="width:' + (hit.tokens ? Math.min(100, (k.tokens / hit.tokens) * 100) : 0).toFixed(2) + '%;background:' + (k.color || 'var(--text-faint)') + '"></span></span>' +
      '<span class="cx-item-n">≈' + fmtCompact(k.tokens) + ' · ' + ctxPctStr(k.tokens, ctxFlameTotal) + '</span>' +
      '<span class="cx-prow-gap"></span>' + ctxSinceHtml(k) + '</a>';
  }
  if (ranked.length > 40) rows += '<div class="cx-more">+' + (ranked.length - 40) + ' more</div>';
  return head + rows;
}

// Fill a pane item's body on first expand — one tool-result group can
// hold a megabyte; only what the reader opens is rendered. Keys are the
// flame's node keys, stable across steps, so what you opened stays open
// while you scrub the history chart.
// The provenance link pins the step it names (a path chip is a focus
// control, not a picture). Capture phase: the link sits inside a zoom
// row / a fold summary, and pinning must win over zooming or toggling.
const ctxPinFromLink = (e) => {
  const a = e.target && e.target.closest ? e.target.closest('[data-cxpin]') : null;
  if (!a || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
  e.preventDefault();
  e.stopPropagation();
  if (!ctxCurThread) return;
  ctxPinned = a.dataset.cxpin;
  renderContextView(ctxCurThread);
};
contextEl.addEventListener('click', ctxPinFromLink, true);
contextEl.addEventListener('keydown', ctxPinFromLink, true);
// "Load the recorded body": the one action on the unavailable panel.
contextEl.addEventListener('click', (e) => {
  const a = e.target && e.target.closest ? e.target.closest('[data-cxload]') : null;
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  ctxLoadBody(a.dataset.cxload, a);
}, true);
contextEl.addEventListener('toggle', (e) => {
  const det = e.target;
  if (!det || !det.dataset || !det.dataset.cxitem) return;
  ctxOpenItems[det.dataset.cxitem] = det.open;
  if (!det.open) return;
  const body = det.querySelector(':scope > .fold-body');
  if (!body || body.dataset.filled) return;
  const g = ctxGraphAt ? ctxGraphOf(ctxGraphAt) : null;
  if (!g) return;
  const node = ctxFlameFind(ctxFlameTree(g, ctxSort !== 'order'), det.dataset.cxitem);
  const it = node && node[node.length - 1].item;
  if (!it) return;
  body.dataset.filled = '1';
  try { body.innerHTML = ctxItemBody(it); }
  catch (err) { body.innerHTML = brokenItem('context item', '', err); }
}, true);

// Zoom + select. One delegated listener on the section, because the
// flame re-renders on every hover-scrub and per-node handlers would be
// rebound hundreds of times a second.
contextEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const t = e.target && e.target.dataset && e.target.dataset.cxnode != null ? e.target : null;
  if (!t) return;
  e.preventDefault();
  t.click();
});
contextEl.addEventListener('click', (e) => {
  const t = e.target && e.target.closest ? e.target.closest('[data-cxzoom],[data-cxnode]') : null;
  if (!t) return;
  e.preventDefault();
  contextEl.classList.remove('cx-summary-mobile-open');
  paintCtxSummary();
  if (t.dataset.cxzoom != null) {
    ctxFocusKey = t.dataset.cxzoom === 'root' ? '' : t.dataset.cxzoom;
  } else {
    // A node with children zooms; a leaf opens. Both select, so the
    // pane always names where you are.
    ctxSelKey = t.dataset.cxnode;
    if (t.dataset.cxkids === '1') ctxFocusKey = t.dataset.cxnode;
  }
  // A ledger line is a control on the GRAPH, and the margin is beside
  // every deck. Clicking one from the stream or the events deck asks
  // to see that category — so it brings the window deck with it.
  if (ctxMode !== 'window' && ctxCurThread) {
    setCtxMode('window');
    renderContextView(ctxCurThread);
    return;
  }
  const gr = document.getElementById('cx-graph');
  if (gr && ctxLast.step) {
    // the margin beside the graph did not move; the inspector repaints
    // for the new pick below (its own scroll resets when the pick
    // changed, and only then)
    const tops = ctxCaptureTops();
    gr.innerHTML = renderCtxGraph(ctxLast.step, ctxLast.addr);
    ctxRestoreTops(tops);
  }
  // a pick opens the inspector — a zoom on a container too, since the
  // panel then lists that container's children ranked
  ctxInspOpen = true;
  ctxRepaintInsp();
  // the ledger row wears the zoom too — margin and chart are one
  // selection, whichever side the click came from
  if (ctxLast.step) ctxRepaintMargin(ctxLast.step, ctxLast.addr);
  tipDetachedGuard(); // the node under the cursor was just replaced
});

// ---- threads in this trace (the multi-session picker) ----
// One trace routinely holds several sessions (a /clear rotates the sid,
// a resume merges a prior run) and each session several threads (the
// chat, its subagents, utility probes). The context tab used to show
// exactly one of them with no way across; this strip is both the
// switcher and the comparison: peak assembled context per thread, all
// bars on ONE scale, so "which session is running hot" is a glance.
// Peaks are provider-reported prompt tokens; the % is against each
// thread's OWN model window (per-model correct), the bar against the
// largest peak on show (comparable).
function renderCtxThreads(threads, sel) {
  const live = threads.filter(x => (x.pairIds || []).length);
  if (live.length < 2) return '';
  const stats = {};
  let scale = 1;
  for (const x of live) {
    const st = ctxThreadStat(x);
    stats[x.key] = st;
    if (st.peak > scale) scale = st.peak;
  }
  const bySid = {};
  const sids = [];
  for (const x of live) {
    const sid = x.sessionId || '';
    if (!bySid[sid]) { bySid[sid] = []; sids.push(sid); }
    bySid[sid].push(x);
  }
  const lastAt = (g) => { let m = 0; for (const x of g) m = Math.max(m, x.lastAt || x.firstAt || 0); return m; };
  sids.sort((a, b) => lastAt(bySid[b]) - lastAt(bySid[a]) || (a < b ? -1 : a > b ? 1 : 0));
  let rows = '';
  for (const sid of sids) {
    const g = bySid[sid].slice().sort((a, b) => (a.firstAt || 0) - (b.firstAt || 0));
    if (sids.length > 1) {
      rows += '<div class="cx-sess"><span class="sess-sid" data-mask="sid">' + escapeHtml(sid ? sid.slice(0, 8) : 'no session id') + '</span>' +
        '<span class="cx-sess-n">' + g.length + ' thread' + (g.length === 1 ? '' : 's') + '</span>' +
        (lastAt(g) ? '<span class="cx-sess-t">' + fmtDateTime(new Date(lastAt(g) * 1000)) + '</span>' : '') + '</div>';
    }
    for (const x of g) {
      const st = stats[x.key];
      const w = ctxWindowOf(x);
      const pct = w && st.peak && st.peak <= w ? Math.round((st.peak / w) * 100) : 0;
      const tip = threadTitle(x) + '\npeak assembled context ' + fmtCompact(st.peak) +
        (w ? ' \u00b7 ' + pct + '% of a ' + fmtCompact(w) + ' window' : ' \u00b7 window unknown') +
        (st.cuts ? '\n' + st.cuts + ' compaction/rewind boundar' + (st.cuts === 1 ? 'y' : 'ies') : '') +
        '\n---\n> click to open this thread\u2019s context';
      rows += '<a class="cx-th' + (x.key === sel.key ? ' selected' : '') + '" href="' + ctxHash(x.key, ctxMode) + '"' +
        ' data-tip="' + escapeHtml(tip) + '">' +
        '<span class="tkind tkind-' + x.kind + '">' + x.kind + '</span>' +
        '<span class="cx-th-label">' + escapeHtml(x.label) + '</span>' +
        '<span class="cx-th-bar"><span class="cx-th-fill" style="width:' + ((st.peak / scale) * 100).toFixed(1) + '%"></span></span>' +
        '<span class="cx-th-n">' + fmtCompact(st.peak) + '</span>' +
        '<span class="cx-th-pct">' + (pct ? pct + '%' : '\u00b7') + '</span>' +
        '<span class="cx-th-cut">' + (st.cuts ? '\u2702' + st.cuts : '') + '</span></a>';
    }
  }
  return '<div class="cx-mblock"><div class="cx-mlabel">other threads<span class="cx-mlabel-r">' +
    sids.length + ' session' + (sids.length === 1 ? '' : 's') + ' \u00b7 peak, one scale</span></div>' +
    '<div class="cx-thlist">' + rows + '</div></div>';
}

// The scroll containers the ledger layout added: the margin itself
// (it can outrun a short viewport), its thread list, and the graph's
// pane. One list, so a fourth one is a one-line change and not a
// fourth forgotten scroll reset.
const CTX_SCROLLERS = ['cx-margin', 'cx-insp-body'];
function ctxCaptureTops() {
  const out = {};
  for (const id of CTX_SCROLLERS) {
    const el = document.getElementById(id);
    if (el && el.scrollTop) out[id] = el.scrollTop;
  }
  const th = contextEl.querySelector('.cx-thlist');
  if (th && th.scrollTop) out.thlist = th.scrollTop;
  return out;
}
function ctxRestoreTops(tops) {
  if (!tops) return;
  for (const id of CTX_SCROLLERS) {
    const el = tops[id] != null && document.getElementById(id);
    if (el) el.scrollTop = tops[id];
  }
  const th = tops.thlist != null && contextEl.querySelector('.cx-thlist');
  if (th) th.scrollTop = tops.thlist;
}

// The margin redraws on every scrub — the balance ticking as you move
// across the overview IS the form. Its own scroll survives (a long
// thread list must not jump), and the threads block is left alone:
// only the balance/ledger/step region depends on the picked step.
function ctxRepaintMargin(s, addr) {
  const el = document.getElementById('cx-bal');
  if (!el) return;
  const box = document.getElementById('cx-margin');
  const top = box ? box.scrollTop : 0;
  el.innerHTML = renderCtxMargin(s, addr);
  if (box) box.scrollTop = top;
}

let ctxThreadKey = null;
const CTX_ZOOM_MAX = 32;
// The time track's hues: the same three the sessions thread header's
// "time" chip already uses, so model/tools/waiting is one vocabulary —
// and the same variables the replay strip's lanes paint with.
const CX_TIME_C = { model: 'var(--lane-model)', tools: 'var(--lane-tools)', waiting: 'var(--lane-waiting)' };
// The cost track's four billed components, bottom-up: cheap to
// expensive. One ramp, not six categorical hues — the cost track must
// never read as a second composition track.
const CX_COST = [
  { k: 'cacheRead', lbl: 'cache read', c: 'var(--cost-read)' },
  { k: 'cacheWrite', lbl: 'cache write', c: 'var(--cost-write)' },
  { k: 'input', lbl: 'input', c: 'var(--cost-input)' },
  { k: 'output', lbl: 'output', c: 'var(--cost-output)' },
];

// ---- the overview's columns ----
// One entry per drawn column, each carrying the STEP SPAN it covers
// (i0..i1 into the flat step list). Step granularity is 1:1; turn
// granularity folds a working loop's steps into one column via the
// tested aggregator. The span is what lets the brush, the dimming and
// the range filter all speak one coordinate system regardless of which
// granularity is on screen.
function ctxColumns(steps, addr) {
  if (ctxGran !== 'turn') {
    return steps.map((s, i) => ({ s, i0: i, i1: i, n: 1, mark: s.mark || '', failed: s.failed ? 1 : 0, ord: (addr[s.pairId] || {}).ord, lbl: '' }));
  }
  const turns = ctxAggregateTurns(steps, addr);
  const out = [];
  let at = 0;
  for (const tb of turns) {
    const i0 = at, i1 = at + tb.steps - 1;
    at = i1 + 1;
    const s = tb.mark && !tb.last.mark ? { ...tb.last, mark: tb.mark } : tb.last;
    out.push({
      s, i0, i1, n: tb.steps, mark: tb.mark || s.mark || '', failed: tb.failed, ord: tb.ord,
      lbl: tb.ord != null ? (tb.ord + 1 < 10 ? '0' + (tb.ord + 1) : '' + (tb.ord + 1)) : '',
    });
  }
  return out;
}

// Per-step wall-clock, for the time track: the request's own duration
// (model), then the gap to the next request of the same working loop —
// tools when the reply made calls, waiting when the harness came back
// on its own. Every figure is a wire timestamp; nothing is estimated.
function ctxStepTime(s, split) {
  const p = pairOf(s.pairId);
  const b = (split && split.byPair && split.byPair[s.pairId]) || {};
  return { model: (p && p.duration) || 0, tools: b.tools || 0, waiting: b.waiting || 0 };
}
function ctxColTime(col, steps, split) {
  const out = { model: 0, tools: 0, waiting: 0 };
  for (let i = col.i0; i <= col.i1 && i < steps.length; i++) {
    const x = ctxStepTime(steps[i], split);
    out.model += x.model; out.tools += x.tools; out.waiting += x.waiting;
  }
  out.total = out.model + out.tools + out.waiting;
  return out;
}

// Per-step cost, for the cost track: the four billed components of one
// request (stepCost memoizes on the pair). An unpriced model draws
// nothing at all — never a $0 column.
function ctxColCost(col, steps, bumpBy) {
  const out = { total: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0, priced: 0, bump: null };
  for (let i = col.i0; i <= col.i1 && i < steps.length; i++) {
    const s = steps[i];
    const c = stepCost(pairOf(s.pairId));
    const b = bumpBy && bumpBy[s.pairId];
    // A turn column folds several steps: the bump it wears is the
    // dearest one under it, so the mark can never point at the cheap
    // one and hide the $3.
    if (b && (!out.bump || b.extra > out.bump.extra)) out.bump = b;
    if (!c) continue;
    out.priced++;
    out.total += c.total;
    out.cacheRead += c.cacheRead;
    out.cacheWrite += c.cacheWrite;
    out.input += c.input;
    out.output += c.output;
  }
  return out;
}

// What a cost bump reads as, in words: the wire fact first, the
// counterfactual (what a warm cache would have saved) second. Shared
// by the overview's tooltip and the events deck, so one bump is one
// sentence wherever it is stated.
function ctxBumpLabel(ev) {
  if (ev.cause === 'expired') {
    return 'cache expired \u00b7 ' + ev.ttl + ' ttl \u00b7 ' + fmtSpan((ev.gap || 0) * 1000) + ' idle';
  }
  if (ev.cause === 'retry') {
    return 'retry after ' + (ev.prevStatus == null ? 'a failed request'
      : ev.prevStatus >= 400 ? ev.prevStatus : 'an interrupted request');
  }
  const why = ev.causeKind === 'system' ? 'system prompt changed'
    : ev.causeKind === 'tools' ? 'tool schemas changed'
    : ev.causeKind === 'compact' ? 'the history was compacted'
    : ev.causeKind === 'model' ? 'the model changed'
    : 'cause not on the wire';
  return 'prefix changed \u00b7 ' + why;
}

function ctxOut(col) { return !!ctxRange && (col.i1 < ctxRange.i0 || col.i0 > ctxRange.i1); }

// The brush window, in column space. The range is stored in STEP
// indices, so a turn-granularity brush covers every column whose span
// touches it — the drawn edge never cuts a column in half.
function ctxBrushHtml(cols) {
  if (!ctxRange || !cols.length) return '';
  let c0 = -1, c1 = -1;
  for (let i = 0; i < cols.length; i++) {
    if (cols[i].i1 >= ctxRange.i0 && cols[i].i0 <= ctxRange.i1) { if (c0 === -1) c0 = i; c1 = i; }
  }
  if (c0 === -1) return '';
  const a = (c0 / cols.length) * 100, b = ((c1 + 1) / cols.length) * 100;
  return '<span class="cx-brush-dim" style="left:0;width:' + a.toFixed(3) + '%"></span>' +
    '<span class="cx-brush-dim" style="left:' + b.toFixed(3) + '%;right:0"></span>' +
    '<span class="cx-brush-win" style="left:' + a.toFixed(3) + '%;width:' + (b - a).toFixed(3) + '%">' +
      '<span class="cx-brush-h l" data-edge="l"></span><span class="cx-brush-h r" data-edge="r"></span></span>';
}

// What the brush says out loud. A range that is not stated is a range
// the reader has to infer from a rectangle.
function ctxRangeCaption(steps, addr) {
  if (!ctxRange) return '';
  const n = ctxRange.i1 - ctxRange.i0 + 1;
  const a = ctxOrdLbl(addr, steps[ctxRange.i0].pairId);
  const b = ctxOrdLbl(addr, steps[Math.min(ctxRange.i1, steps.length - 1)].pairId);
  const span = a && b ? (a === b ? a : a + ' → ' + b) : '';
  // What the span cost — the one number a selected range owes, since
  // the balance deliberately stays with the pinned step.
  let spend = 0;
  for (let i = ctxRange.i0; i <= ctxRange.i1 && i < steps.length; i++) {
    const c = stepCost(pairOf(steps[i].pairId));
    if (c) spend += c.total;
  }
  return n + ' of ' + steps.length + ' selected' + (span ? ' · ' + span : '') +
    (spend > 0 ? ' · \u2248' + fmtCost(spend) : '');
}

function ctxTrackStyle(n) {
  // Cap the whole shared axis, so short runs pack left and brushing,
  // timing and cost still use exactly the same column coordinates.
  return 'width:min(' + (ctxZoom * 100).toFixed(2) + '%, ' + (Math.max(1, n) * 30 * ctxZoom).toFixed(2) + 'px)';
}

// ---- the overview ----
// Three tracks on one x axis under one brush — what the window held,
// where the wall-clock went, what it cost. It is the page's time
// axis: the PIN it sets drives the balance and the window deck, the
// RANGE it brushes scopes the stream and the events.
function renderCtxOverview(steps, addr, cols, maxT, split, loops, bumpBy) {
  const N = cols.length;
  let maxTime = 0;
  const times = [];
  const hasTime = !!(split && split.steps > 1 && split.wall > 0);
  if (hasTime) {
    for (const c of cols) { const x = ctxColTime(c, steps, split); times.push(x); if (x.total > maxTime) maxTime = x.total; }
  }
  // The third track: what each step cost. Drawn only when the catalog
  // priced at least one step of this thread — a track of empty columns
  // states nothing.
  // The scale is the dearest column that is NOT a bump. A bump is an
  // outlier by definition (one $6.85 step over 262 at ~$0.20), and
  // scaling to it flattens the trend the track exists to show. A bump
  // column clips at full height instead: it already wears the $ mark
  // and its tooltip states the real figure and that it is off scale.
  let maxCost = 0, maxAll = 0;
  const spend = [];
  for (const c of cols) {
    const x = ctxColCost(c, steps, bumpBy);
    spend.push(x);
    if (x.total > maxAll) maxAll = x.total;
    if (!x.bump && x.total > maxCost) maxCost = x.total;
  }
  if (!maxCost) maxCost = maxAll; // every priced column is a bump: nothing to clip against
  const hasCost = maxCost > 0;
  let ctxCols = '', timeCols = '', costCols = '';
  for (let i = 0; i < N; i++) {
    const c = cols[i], s = c.s;
    const total = ctxStepTotal(s);
    const hpct = Math.max(2, (total / maxT) * 100);
    const extra = c.n > 1 ? c.n + ' steps in this turn' + (c.failed ? ' · ' + c.failed + ' failed' : '') : '';
    const out = ctxOut(c) ? ' out' : '';
    ctxCols += '<span class="cx-colw' + (s.pairId === ctxPinned ? ' pinned' : '') + (c.mark ? ' cut' : '') + out +
      '" data-cxbar="' + escapeHtml(s.pairId) + '" data-cxc="' + i + '"' +
      ' data-tip="' + escapeHtml(ctxBarTip(s, addr, extra)) + '">' +
      (c.mark ? '<span class="cx-mark">✂</span>' : '') +
      '<span class="cx-col' + (s.failed ? ' cx-col-failed' : '') + '" style="height:' + hpct.toFixed(2) + '%">' +
      ctxColSegs(s) + '</span>' +
      (c.lbl ? '<span class="cx-tlbl">' + escapeHtml(c.lbl) + '</span>' : '') + '</span>';
    if (hasCost) {
      const cc = spend[i];
      let csegs = '';
      for (const k of CX_COST) {
        if (!cc[k.k]) continue;
        csegs += '<span style="height:' + ((cc[k.k] / cc.total) * 100).toFixed(2) + '%;background:' + k.c + '"></span>';
      }
      const bits = [(ctxOrdLbl(addr, s.pairId) || 'wire request') + (s.model ? ' \u00b7 ' + shortModel(s.model) : '')];
      if (cc.priced) {
        bits.push('\u2248' + fmtCost(cc.total) + (c.n > 1 ? ' over ' + c.n + ' steps' : ''));
        bits.push(CX_COST.map(k => k.lbl + ' \u2248' + fmtCost(cc[k.k])).join(' \u00b7 '));
      } else bits.push('no catalog price for this model \u2014 unpriced');
      if (s.cacheRead > 0 && s.actualIn) bits.push(Math.round((s.cacheRead / s.actualIn) * 100) + '% of the prompt came from cache');
      else if (s.actualIn != null) bits.push('cold \u2014 nothing came from cache');
      if (cc.bump) bits.push(ctxBumpLabel(cc.bump) + ' \u00b7 \u2248' + fmtCost(cc.bump.extra) + ' over warm');
      const clipped = cc.total > maxCost;
      if (clipped) bits.push('off scale \u2014 the track tops out at \u2248' + fmtCost(maxCost) + ', the dearest step that was not a bump');
      costCols += '<span class="cx-cw' + out + '" data-cxbar="' + escapeHtml(s.pairId) + '" data-cxc="' + i + '"' +
        ' data-tip="' + escapeHtml(bits.join('\n') + '\n---\n> every dollar is an estimate from catalog rates') + '">' +
        (cc.bump ? '<span class="cx-cmark">$</span>' : '') +
        (cc.total
          ? '<span class="cx-cb" style="height:max(2px,' + Math.min(100, (cc.total / maxCost) * 100).toFixed(2) + '%)">' + csegs + '</span>'
          : '') + '</span>';
    }
    if (!hasTime) continue;
    const x = times[i];
    let segs = '';
    for (const k of ['model', 'tools', 'waiting']) {
      if (!x[k]) continue;
      segs += '<span style="height:' + ((x[k] / x.total) * 100).toFixed(2) + '%;background:' + CX_TIME_C[k] + '"></span>';
    }
    const tip = (ctxOrdLbl(addr, s.pairId) || 'wire request') +
      (x.total ? '\nmodel ' + fmtSpan(x.model) +
        (x.tools ? '\ntools ' + fmtSpan(x.tools) : '') + (x.waiting ? '\nwaiting ' + fmtSpan(x.waiting) : '')
        : '\nno duration on the wire for this step') +
      '\n---\n> every figure is a wire timestamp';
    timeCols += '<span class="cx-tw' + out + '" data-cxbar="' + escapeHtml(s.pairId) + '" data-cxc="' + i + '"' +
      ' data-tip="' + escapeHtml(tip) + '">' +
      (x.total && maxTime
        ? '<span class="cx-tb" style="height:max(2px,' + ((x.total / maxTime) * 100).toFixed(2) + '%)">' + segs + '</span>'
        : '') + '</span>';
  }
  const gut = '<div class="cx-ov-gut">' +
    '<div class="cx-ov-gl" style="height:var(--cx-ov-h)"><span>' + fmtCompact(maxT) + '</span><span class="cx-ov-gn">ctx</span></div>' +
    (hasTime ? '<div class="cx-ov-gl" style="height:var(--cx-ov-th)"><span>' + fmtSpan(maxTime) + '</span><span class="cx-ov-gn">time</span></div>' : '') +
    (hasCost ? '<div class="cx-ov-gl" style="height:var(--cx-ov-ch)"><span>\u2248' + fmtCost(maxCost) + '</span><span class="cx-ov-gn">cost</span></div>' : '') +
    '</div>';
  const tracks = '<div class="cx-ov-tracks" id="cx-tracks" style="' + ctxTrackStyle(N) + '">' +
    '<div class="cx-chart">' + ctxCols + '</div>' +
    (hasTime ? '<div class="cx-time">' + timeCols + '</div>' : '') +
    (hasCost ? '<div class="cx-cost">' + costCols + '</div>' : '') +
    '<div class="cx-brush" id="cx-brush">' + ctxBrushHtml(cols) + '</div>' +
    '</div>';
  const cap = steps.length + ' wire request' + (steps.length === 1 ? '' : 's') +
    ' · ' + loops + ' working loop' + (loops === 1 ? '' : 's');
  const bar = '<div class="cx-ov-bar">' +
    '<span>' + escapeHtml(cap) + '</span>' +
    '<span class="cx-ov-sel" id="cx-ov-sel" data-tip="the brushed range — it scopes the stream and the events, never the balance\n---\n> drag inside it to move it · drag an edge to resize · esc clears">' +
      escapeHtml(ctxRangeCaption(steps, addr)) + '</span>' +
    '<span class="cx-ov-tools">' +
      '<button class="cx-fchip' + (ctxGran === 'step' ? ' active' : '') + '" data-cxgran="step" title="one column per wire request">step</button>' +
      '<button class="cx-fchip' + (ctxGran === 'turn' ? ' active' : '') + '" data-cxgran="turn" title="one column per working loop — its deepest step is the face">turn</button>' +
      '<button class="icon-btn" data-cxzoomb="out" aria-label="Zoom out" title="Zoom out">' + UI_ICONS.zoomOut + '</button>' +
      '<span class="cx-ov-z" id="cx-ov-z">' + (ctxZoom > 1 ? ctxZoom.toFixed(1) + '×' : 'fit') + '</span>' +
      '<button class="icon-btn" data-cxzoomb="in" aria-label="Zoom in" title="Zoom in">' + UI_ICONS.zoomIn + '</button>' +
      '<button class="icon-btn" data-cxzoomb="fit" aria-label="Reset overview" title="Fit overview and clear range">' + UI_ICONS.scan + '</button>' +
    '</span></div>';
  return '<div class="cx-ov" id="cx-ov">' + bar +
    '<div class="cx-ov-body">' + gut + '<div class="cx-ov-scroll" id="cx-ov-scroll">' + tracks + '</div></div></div>';
}

// ---- where the thread's wall-clock went (margin block) ----
// The time track's totals and its legend. It lives in the margin
// because it is a standing total, not an event — and because a track
// whose colors are never named is a decoration.
function renderCtxTimeBlock(split) {
  if (!split || split.steps < 2 || !split.wall) return '';
  const other = Math.max(0, split.wall - split.model - split.tools - split.waiting - split.between);
  const lanes = [
    { k: 'model', v: split.model, c: CX_TIME_C.model },
    { k: 'tools', v: split.tools, c: CX_TIME_C.tools },
    { k: 'waiting', v: split.waiting, c: CX_TIME_C.waiting },
    { k: 'between turns', v: split.between, c: 'var(--border)' },
    { k: 'other', v: other, c: 'var(--border)' },
  ].filter(x => x.v > 0);
  if (!lanes.length) return '';
  const seg = lanes.map(x => '<span class="cx-lane" style="flex:' + x.v + ';background:' + x.c + '" title="' + x.k + ' ' + fmtSpan(x.v) + '"></span>').join('');
  const key = lanes.filter(x => x.k !== 'other').map(x =>
    '<span><i style="background:' + x.c + '"></i>' + x.k + ' ' + fmtSpan(x.v) + '</span>').join('');
  return '<div class="cx-mblock"><div class="cx-mlabel">where the time went<span class="cx-mlabel-r">' + fmtSpan(split.wall) + ' wall</span></div>' +
    '<div class="cx-lanes">' + seg + '</div><div class="cx-lane-key">' + key + '</div></div>';
}

// ---- where the thread's money went (margin block) ----
// The cost track's totals and the legend that names its four hues,
// then the models it was spent on, then the bumps — the steps that
// paid twice for a prefix. Every figure is an ESTIMATE from catalog
// rates; the block says so once, in its right label, and every number
// wears the ≈.
function ctxPct(v, total) {
  const p = total > 0 ? (v / total) * 100 : 0;
  return p >= 0.5 ? Math.round(p) + '%' : v > 0 ? '&lt;1%' : '0%';
}
function renderCtxCostBlock(cost, bumps) {
  if (!cost || !cost.steps || !(cost.total > 0)) return '';
  const parts = CX_COST.filter(x => cost[x.k] > 0);
  const seg = parts.map(x =>
    '<span class="cx-lane" style="flex:' + cost[x.k] + ';background:' + x.c + '" title="' + x.lbl + ' \u2248' + fmtCost(cost[x.k]) + '"></span>').join('');
  const key = parts.map(x =>
    '<span><i style="background:' + x.c + '"></i>' + x.lbl + ' \u2248' + fmtCost(cost[x.k]) + ' ' + ctxPct(cost[x.k], cost.total) + '</span>').join('');
  let h = '<div class="cx-mblock"><div class="cx-mlabel">where the money went' +
    '<span class="cx-mlabel-r">\u2248' + fmtCost(cost.total) + ' est</span></div>' +
    '<div class="cx-lanes">' + seg + '</div><div class="cx-lane-key">' + key + '</div>';
  const models = Object.keys(cost.byModel).sort((a, b) => cost.byModel[b].total - cost.byModel[a].total);
  if (models.length > 1) {
    for (const m of models) {
      const e = cost.byModel[m];
      h += '<div class="cx-mrow"><span>' + escapeHtml(shortModel(m)) + '</span>' +
        '<span class="cx-mrow-n">\u2248' + fmtCost(e.total) + ' \u00b7 ' + ctxPct(e.total, cost.total) + '</span></div>';
    }
  }
  if (bumps && bumps.length) {
    let extra = 0;
    for (const b of bumps) extra += b.extra;
    const tip = 'steps that re-bought a prefix a warm cache would have read \u2014 expired, changed, or never banked' +
      '\n\u2248' + fmtCost(extra) + ' is the difference against reading those tokens from cache' +
      '\n---\n> click to list them in the events deck';
    h += '<button class="cx-mrow" data-cxbumps="1" data-tip="' + escapeHtml(tip) + '">' +
      '<span>' + bumps.length + ' cost bump' + (bumps.length === 1 ? '' : 's') + '</span>' +
      '<span class="cx-mrow-n">\u2248' + fmtCost(extra) + ' over warm</span></button>';
  }
  if (cost.unpriced) {
    h += '<div class="cx-mrow"><span>' + cost.unpriced + ' step' + (cost.unpriced === 1 ? '' : 's') + ' unpriced</span>' +
      '<span class="cx-mrow-n">no catalog rate</span></div>';
  }
  return h + '</div>';
}

// ---- quota, as the client polled it (margin block) ----
// Claude Code asks /api/oauth/usage every ~10 minutes; the answer is
// the only account-wide budget fact on the wire. It belongs to the
// TRACE, not the thread, so it sits outside #cx-bal and does not
// repaint on a scrub. Absolute reset times, never a countdown — a
// rendered page must not go stale. Clients that never poll (codex,
// grok, kimi, opencode) render nothing.
function ctxHhmm(iso) {
  const d = new Date(iso);
  return isFinite(d.getTime()) ? fmtTime(d).slice(0, 5) : '';
}
function renderCtxQuotaBlock(polls) {
  if (!polls || !polls.length) return '';
  const last = polls[polls.length - 1];
  const first = polls[0];
  let h = '<div class="cx-mblock"><div class="cx-mlabel">quota' +
    '<span class="cx-mlabel-r">' + polls.length + ' poll' + (polls.length === 1 ? '' : 's') + '</span></div>';
  for (const l of last.limits) {
    const p = Math.max(0, Math.min(100, l.percent));
    const c = (l.severity && l.severity !== 'normal') || p >= 90 ? 'var(--red)' : p >= 75 ? 'var(--amber)' : 'var(--text-muted)';
    const at = l.resetsAt ? ctxHhmm(l.resetsAt) : '';
    h += '<div class="cx-qrow"><span class="cx-qlabel">' + escapeHtml(l.label) + '</span>' +
      '<span class="cx-track"><span class="cx-fill" style="--cx:' + c + ';width:' + p.toFixed(0) + '%"></span></span>' +
      '<span class="cx-qn">' + Math.round(l.percent) + '%</span>' +
      '<span class="cx-qr">' + (at ? 'resets ' + at : '') + '</span></div>';
  }
  if (last.credits) {
    const d = Math.pow(10, last.credits.decimalPlaces);
    h += '<div class="cx-mrow"><span>credits</span><span class="cx-mrow-n" data-mask="usage">' +
      escapeHtml((last.credits.used / d) + '/' + (last.credits.limit / d) + ' ' + last.credits.currency) + '</span></div>';
  }
  if (polls.length > 1) {
    for (const l of last.limits) {
      const f = (first.limits || []).filter(x => x.label === l.label)[0];
      if (!f || Math.round(f.percent) === Math.round(l.percent)) continue;
      h += '<div class="cx-mrow"><span>' + escapeHtml(l.label) + ' ' + Math.round(f.percent) + '% → ' +
        Math.round(l.percent) + '% over this trace</span></div>';
    }
  }
  return h + '<div class="cx-qfoot">as polled by the client at ' + fmtTime(new Date(last.t * 1000)) + '</div></div>';
}

// ---- the deck: three readings of one selection ----
function ctxRangeIds(steps) {
  if (!ctxRange) return null;
  const ids = {};
  for (let i = ctxRange.i0; i <= ctxRange.i1 && i < steps.length; i++) ids[steps[i].pairId] = 1;
  return ids;
}

function renderCtxSelection(steps, focus, addr) {
  const i = steps.indexOf(focus);
  const name = (ctxSummaryCollapsed ? 'Expand' : 'Collapse') + ' context summary';
  return '<div class="cx-selection">' +
    '<button class="icon-btn" id="cx-summary-toggle" data-cxsummary="toggle" aria-controls="cx-margin" aria-label="' + name + '" title="' + name + '">' + UI_ICONS.panelLeftClose + '</button>' +
    '<div class="cx-step-picker"><button class="icon-btn" data-cxstep="prev" aria-label="Previous request" title="Previous request"' + (i <= 0 ? ' disabled' : '') + '>' + UI_ICONS.arrowLeft + '</button>' +
    '<label>Request <input type="number" id="cx-step-number" min="1" max="' + steps.length + '" value="' + (i + 1) + '" aria-label="Request number"></label><span>of ' + steps.length + '</span>' +
    '<button class="icon-btn" data-cxstep="next" aria-label="Next request" title="Next request"' + (i >= steps.length - 1 ? ' disabled' : '') + '>' + UI_ICONS.arrowRight + '</button></div>' +
    '<span class="cx-selected-at">' + escapeHtml(ctxOrdLbl(addr, focus.pairId) || '') + (focus.t ? ' · ' + fmtTime(new Date(focus.t * 1000)) : '') + '</span>' +
    '<span class="cx-pin-state">' + (ctxPinned ? 'Pinned' : 'Latest response') + '</span>' +
    '<button class="icon-btn" data-cxstep="latest" aria-label="Follow latest request" aria-pressed="' + !ctxPinned + '" title="Follow latest request">' + UI_ICONS.skipForward + '</button>' +
    '<button class="icon-btn" id="cx-overview-toggle" aria-controls="cx-ov" aria-expanded="' + !ctxOverviewCollapsed + '" aria-label="' + (ctxOverviewCollapsed ? 'Expand' : 'Collapse') + ' overview" title="' + (ctxOverviewCollapsed ? 'Expand' : 'Collapse') + ' overview">' + (ctxOverviewCollapsed ? UI_ICONS.panelTopOpen : UI_ICONS.panelTopClose) + '</button></div>';
}
function paintCtxSummary() {
  const b = document.getElementById('cx-summary-toggle');
  if (!b) return;
  const narrow = contextEl.clientWidth > 0 && contextEl.clientWidth <= 1000;
  const open = narrow ? contextEl.classList.contains('cx-summary-mobile-open') : !ctxSummaryCollapsed;
  const label = (open ? 'Collapse' : 'Expand') + ' context summary';
  b.setAttribute('aria-expanded', String(open)); b.setAttribute('aria-label', label); b.title = label; b.dataset.tip = label;
  b.innerHTML = open ? UI_ICONS.panelLeftClose : UI_ICONS.panelLeftOpen;
}
window.addEventListener('resize', paintCtxSummary);
function wireCtxSelection(t, steps) {
  const number = document.getElementById('cx-step-number');
  number.onchange = () => {
    const n = Number(number.value);
    if (!Number.isInteger(n) || n < 1 || n > steps.length) { number.value = steps.indexOf(ctxFocusStep(steps)) + 1; return; }
    ctxPinned = steps[n - 1].pairId;
    renderContextView(t);
  };
  contextEl.querySelectorAll('[data-cxstep]').forEach(b => b.addEventListener('click', () => {
    const i = steps.indexOf(ctxFocusStep(steps));
    ctxPinned = b.dataset.cxstep === 'latest' ? null : steps[Math.max(0, Math.min(steps.length - 1, i + (b.dataset.cxstep === 'next' ? 1 : -1)))].pairId;
    renderContextView(t);
  }));
  const narrow = () => contextEl.clientWidth > 0 && contextEl.clientWidth <= 1000;
  contextEl.querySelectorAll('[data-cxsummary]').forEach(b => b.addEventListener('click', () => {
    if (narrow()) contextEl.classList.toggle('cx-summary-mobile-open', b.dataset.cxsummary !== 'close' && !contextEl.classList.contains('cx-summary-mobile-open'));
    else { ctxSummaryCollapsed = !ctxSummaryCollapsed; localStorage.setItem('cctrace-ctx-summary', ctxSummaryCollapsed ? 'closed' : 'open'); }
    contextEl.classList.toggle('cx-summary-hidden', ctxSummaryCollapsed);
    paintCtxSummary();
  }));
  paintCtxSummary();
  document.getElementById('cx-overview-toggle').onclick = () => {
    ctxOverviewCollapsed = !ctxOverviewCollapsed;
    localStorage.setItem('cctrace-ctx-overview', ctxOverviewCollapsed ? 'closed' : 'open');
    renderContextView(t);
  };
}

function renderContextView(t, opts) {
  const deckOnly = !!(opts && opts.deckOnly && ctxThreadKey === t.key && contextEl.querySelector('#cx-canvas'));
  // Switching threads drops the pin, the brush and the zoom — they name
  // pairs and positions of the OLD thread. The deck, the granularity
  // and the lenses are preferences and stay.
  if (ctxThreadKey !== t.key) {
    ctxThreadKey = t.key; ctxPinned = null; ctxRange = null; ctxZoom = 1;
    ctxFocusKey = ''; ctxSelKey = ''; ctxEvSel = null;
    if (contextEl.clientWidth > 0 && contextEl.clientWidth <= 1000) ctxInspOpen = false;
    contextEl.classList.remove('cx-summary-mobile-open');
  }
  const d = ctxData(t);
  const tl = d.tl;
  const addr = d.addr;
  const steps = tl.steps;
  ctxCurThread = t;
  if (!ctxSince || ctxSince.key !== t.key || ctxSince.n !== t.turns.length) {
    ctxSince = { key: t.key, n: t.turns.length, spine: t.turns, sigs: t.turns.map(x => ctxTurnSig(x && x.blocks)), addr, winPair: null, win: null, winEnd: 0 };
  } else ctxSince.addr = addr;
  if (!steps.length) {
    contextEl.innerHTML = '<div class="empty">No model calls in this thread yet.</div>';
    return;
  }
  // A live capture appends steps under a held brush: clamp, never drop.
  if (ctxRange) {
    ctxRange.i0 = Math.max(0, Math.min(steps.length - 1, ctxRange.i0));
    ctxRange.i1 = Math.max(ctxRange.i0, Math.min(steps.length - 1, ctxRange.i1));
  }
  const focus = ctxFocusStep(steps);
  let win = ctxWindowOf(t);
  const anchor = focus ? ctxStepTotal(focus) : 0;
  // Sanity: a provider-reported prompt LARGER than the resolved window
  // proves the window wrong (stale catalog, an unlisted long-context
  // tier). Show no denominator rather than "100% of context used".
  if (win && anchor > win) win = 0;
  ctxWin = win;

  const split = d.split;
  const cols = ctxColumns(steps, addr);
  const maxT = Math.max(1, tl.maxTotal);
  const inIds = ctxRangeIds(steps);
  const evAll = inIds ? d.events.filter(ev => inIds[ev.pairId]) : d.events;
  // pairId -> the step's cost bump, for the overview's $ marks
  const bumpBy = {};
  for (const b of d.bumps) bumpBy[b.pairId] = b;

  // ---- head ----
  const head = '<div class="cx-head">' +
    '<select id="cx-thread-jump" aria-label="Context thread">' + threadOptions(getThreads()) + '</select>' +
    modelChip(t) +
    (t.sessionId ? '<span class="sess-sid" data-mask="sid">' + escapeHtml(t.sessionId.slice(0, 8)) + '</span>' : '') +
    '<a class="cx-goto" href="' + threadHash(t.key) + '" title="Open this thread in Sessions">Session ' + UI_ICONS.arrowRight + '</a>' +
    '</div>' + renderCtxSelection(steps, focus, addr);

  // ---- the deck bar + the picked deck ----
  const leveled = tjBuild(t);
  const injN = evAll.filter(ev => ev.kind === 'inject').length;
  const compEvs = evAll.filter(ev => ev.kind === 'compact');
  let reclaimed = 0;
  for (const ev of compEvs) if (ev.tokens < 0) reclaimed += -ev.tokens;
  const modeBtn = (m, n, tip) => '<button class="cx-mode' + (ctxMode === m ? ' active' : '') + '" role="tab" aria-selected="' + (ctxMode === m) + '" data-cxmode="' + m + '" title="' + escapeHtml(tip) + '">' + m +
    (n != null ? '<span class="cx-mode-n">' + n + '</span>' : '') + '</button>';
  let right = '', hint = '', deck = '';
  if (ctxMode === 'stream') {
    right = renderStreamControls(leveled.hidden);
    const bounds = tjRangeBounds(inIds);
    hint = bounds ? Math.max(0, bounds.hi - bounds.lo + 1) + ' of ' + tjRecs.length + ' records in selected range' : '';
    deck = renderCtxStream(leveled, bounds);
  } else if (ctxMode === 'events') {
    right = '<span class="tj-toolbar">' + ctxEventChips(evAll) + '</span>';
    const bumpEvs = evAll.filter(ev => ev.kind === 'cost');
    let overWarm = 0;
    for (const ev of bumpEvs) overWarm += ev.extra;
    hint = [
      injN ? injN + ' injection' + (injN === 1 ? '' : 's') : '',
      compEvs.length ? compEvs.length + ' compaction' + (compEvs.length === 1 ? '' : 's') : '',
      reclaimed ? fmtCompact(reclaimed) + ' reclaimed' : '',
      bumpEvs.length ? bumpEvs.length + ' cost bump' + (bumpEvs.length === 1 ? '' : 's') + ' · ≈' + fmtCost(overWarm) + ' over warm' : '',
    ].filter(Boolean).join(' · ');
    deck = '<div id="cx-events">' + renderCtxEvents(evAll, addr) + '</div>';
  } else {
    right = '<span class="tj-toolbar">' +
      '<button class="cx-fchip' + (ctxSort === 'size' ? ' active' : '') + '" data-cxsort="size" title="heaviest node first — what is eating the window">by size</button>' +
      '<button class="cx-fchip' + (ctxSort === 'order' ? ' active' : '') + '" data-cxsort="order" title="wire order — how the window was assembled">in order</button>' +
      '</span>';
    hint = !focus.sums ? ''
      : focus.derived ? 'Composition estimated from the request that kept this history'
      : focus.threadFrom ? 'Composition estimated from the message thread this request continues'
      : 'Composition estimated from the captured request';
    deck = '<div id="cx-graph">' + renderCtxGraph(focus, addr) + '</div>';
  }
  const bar = '<div class="cx-modes" role="tablist" aria-label="Context views">' +
    modeBtn('window', null, 'what the model is carrying at the pinned step, decomposed') +
    modeBtn('stream', tjRecs.length, 'every record the run produced, in order — injections inline') +
    modeBtn('events', evAll.length, 'what grew or reclaimed the window') +
    '</div><div class="cx-controls">' + right + '</div>';

  const margin = deckOnly ? '' : '<aside class="cx-margin" id="cx-margin">' +
    '<div class="cx-summary-head"><span>Context summary</span><button class="icon-btn" data-cxsummary="close" aria-label="Close context summary" title="Close context summary">' + UI_ICONS.x + '</button></div>' +
    '<div id="cx-bal">' + renderCtxMargin(focus, addr) + '</div>' +
    renderCtxCostBlock(d.cost, d.bumps) +
    renderCtxTimeBlock(split) +
    renderCtxQuotaBlock(usagePolls(pairs)) +
    renderCtxThreads(getThreads(), t) +
    '</aside>';
  // The inspector renders AFTER the deck: the window deck's pick
  // resolves against the icicle layout it just drew, the events
  // deck's against the rows it just rolled.
  ctxAddr = addr;
  const insp = renderCtxInsp();
  const canvas = '<div class="cx-canvas mode-' + ctxMode + '" id="cx-canvas">' + bar +
    (hint ? '<div class="cx-deck-hint">' + hint + '</div>' : '') +
    '<div class="cx-deck" id="cx-deck"><div class="cx-deck-main" id="cx-deck-main">' + deck + '</div>' +
    '<aside class="cx-insp" id="cx-insp"' + (insp ? '' : ' hidden') + '>' + insp + '</aside></div></div>';

  // ---- assemble, preserving every position a live pair would steal ----
  // A live capture re-renders this whole view on every pair arrival, so
  // every scroll position in it must survive. Yanking a reader back to
  // the top of a list they were reading is the one thing ui.md's
  // terminal semantics forbid outright.
  const oldOv = document.getElementById('cx-ov-scroll');
  const ovLeft = oldOv ? (oldOv.scrollLeft + oldOv.clientWidth >= oldOv.scrollWidth - 8 ? -1 : oldOv.scrollLeft) : -1;
  const oldMain = document.getElementById('cx-deck-main');
  const mainTop = oldMain ? oldMain.scrollTop : 0;
  const oldList = document.getElementById('tj-list');
  const listTop = oldList ? oldList.scrollTop : 0;
  const oldSearch = document.getElementById('tj-search');
  const searchFocused = !!oldSearch && document.activeElement === oldSearch;
  const caret = searchFocused ? oldSearch.selectionStart : 0;
  const keepTops = ctxCaptureTops();
  // ...except the inspector's, when its PICK changed under it (←/→
  // walking the pin, a thread switch, a facet switch): its old offset
  // points into content that is no longer there. Same pick, live
  // pair: keep it.
  if (ctxInspChanged) delete keepTops['cx-insp-body'];

  contextEl.classList.toggle('cx-summary-hidden', ctxSummaryCollapsed);
  contextEl.classList.toggle('cx-overview-hidden', ctxOverviewCollapsed);
  if (deckOnly) document.getElementById('cx-canvas').outerHTML = canvas;
  else contextEl.innerHTML = head +
    renderCtxOverview(steps, addr, cols, maxT, split, loopCountOf(t), bumpBy) +
    '<div class="cx-cols"><button class="cx-summary-dismiss" data-cxsummary="close" aria-label="Close context summary" tabindex="-1"></button>' + margin + canvas + '</div>';

  if (!deckOnly) {
    const picker = document.getElementById('cx-thread-jump');
    picker.value = t.key;
    picker.onchange = () => { location.hash = ctxHash(picker.value, ctxMode); };
    wireCtxSelection(t, steps);
  }

  ctxRestoreTops(keepTops);
  const mainEl = document.getElementById('cx-deck-main');
  if (mainEl) mainEl.scrollTop = mainTop;
  const listEl = document.getElementById('tj-list');
  if (listEl) listEl.scrollTop = listTop;
  const inspEl = document.getElementById('cx-insp');
  if (inspEl) inspEl.querySelectorAll('details[data-raw][open]').forEach(fillRaw);
  const ov = document.getElementById('cx-ov-scroll');
  // The overview sticks to the newest edge when it was already there —
  // a live run's newest request must not walk off screen.
  if (ov) ov.scrollLeft = ovLeft >= 0 ? ovLeft : ov.scrollWidth;
  const search = document.getElementById('tj-search');
  if (search && searchFocused) { search.focus(); try { search.setSelectionRange(caret, caret); } catch {} }
  if (search) search.addEventListener('input', () => { tjQuery = search.value; repaintDeck(); });
  tipDetachedGuard();

  // Repaint just the deck: the level/kind/search/sort/filter controls
  // change ONE reading, and rebuilding the overview under the reader's
  // cursor to change a filter is the flicker this shell exists to
  // avoid.
  function repaintDeck() { renderContextView(t, { deckOnly: true }); }

  if (ctxMode === 'stream') wireCtxStream(contextEl, repaintDeck);
  wireCtxInsp(contextEl);
  contextEl.querySelectorAll('[data-cxmode]').forEach(b => b.addEventListener('click', () => {
    setCtxMode(b.dataset.cxmode);
    history.replaceState(null, '', ctxHash(t.key, ctxMode));
    repaintDeck();
  }));
  contextEl.querySelectorAll('[data-tjlvl]').forEach(b => b.addEventListener('click', () => {
    tjLevel = b.dataset.tjlvl; localStorage.setItem('cctrace-tj-level', tjLevel); repaintDeck();
  }));
  contextEl.querySelectorAll('[data-tjkind]').forEach(b => b.addEventListener('click', () => {
    tjFilter = b.dataset.tjkind; repaintDeck();
  }));
  contextEl.querySelectorAll('[data-cxsort]').forEach(b => b.addEventListener('click', () => {
    ctxSort = b.dataset.cxsort; localStorage.setItem('cctrace-ctx-sort', ctxSort); repaintDeck();
  }));
  contextEl.querySelectorAll('[data-evf]').forEach(b => b.addEventListener('click', () => {
    ctxEvFilter = b.dataset.evf; repaintDeck();
  }));
  // The margin's bumps line is a control: it opens the events deck
  // already filtered to the cost events it counted.
  if (!deckOnly) contextEl.querySelectorAll('[data-cxbumps]').forEach(b => b.addEventListener('click', () => {
    setCtxMode('events');
    ctxEvFilter = 'cost';
    history.replaceState(null, '', ctxHash(t.key, ctxMode));
    renderContextView(t);
  }));
  if (!deckOnly) contextEl.querySelectorAll('[data-cxgran]').forEach(b => b.addEventListener('click', () => {
    ctxGran = b.dataset.cxgran; localStorage.setItem('cctrace-ctx-gran', ctxGran); renderContextView(t);
  }));

  if (!deckOnly) wireCtxOverview(t, steps, addr, cols);
}

// Wheel zoom around the cursor, shared by every horizontal overview
// (the context overview's tracks, the replay strip's lanes): the
// point under the pointer stays put while the track's WIDTH grows,
// so the reader zooms into what they were looking at. shift/ctrl are
// left to the browser (native horizontal scroll, page zoom).
function wireWheelZoom(scrollEl, trackEl, o) {
  if (!scrollEl || !trackEl || !scrollEl.addEventListener) return;
  scrollEl.addEventListener('wheel', (e) => {
    if (e.shiftKey || e.ctrlKey || !e.deltaY) return;
    e.preventDefault();
    const r = scrollEl.getBoundingClientRect();
    const x = e.clientX - r.left;
    const before = (scrollEl.scrollLeft + x) / Math.max(1, trackEl.offsetWidth);
    const cur = o.get();
    const next = Math.max(1, Math.min(o.max, cur * (e.deltaY < 0 ? 1.25 : 0.8)));
    if (Math.abs(next - cur) < 0.001) return;
    o.set(next);
    o.apply();
    scrollEl.scrollLeft = before * trackEl.offsetWidth - x;
  }, { passive: false });
}

// ---- the overview's interaction (the DevTools part) ----
// Hover scrubs, click pins, drag brushes a range, the handles resize
// it, the window pans it, the wheel zooms around the cursor. All of it
// repaints IN PLACE — a full re-render on every pointer move would
// rebuild a 400k-token decomposition sixty times a second.
function wireCtxOverview(t, steps, addr, cols) {
  const tracks = document.getElementById('cx-tracks');
  const scroll = document.getElementById('cx-ov-scroll');
  if (!tracks || !scroll) return;
  const N = cols.length;

  // Selection changes on click or brush completion; hover only shows a tooltip.

  const colAt = (clientX) => {
    const r = tracks.getBoundingClientRect();
    if (!r.width) return 0;
    return Math.max(0, Math.min(N - 1, Math.floor(((clientX - r.left) / r.width) * N)));
  };
  const paintBrush = () => {
    const br = document.getElementById('cx-brush');
    if (br) br.innerHTML = ctxBrushHtml(cols);
    tracks.querySelectorAll('[data-cxc]').forEach(el => {
      el.classList.toggle('out', ctxOut(cols[+el.dataset.cxc]));
    });
    const cap = document.getElementById('cx-ov-sel');
    if (cap) cap.textContent = ctxRangeCaption(steps, addr);
  };
  const setRange = (a, b) => {
    const lo = cols[Math.min(a, b)], hi = cols[Math.max(a, b)];
    ctxRange = { i0: lo.i0, i1: hi.i1 };
    paintBrush();
  };

  let drag = null;
  tracks.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const handle = e.target && e.target.closest ? e.target.closest('.cx-brush-h') : null;
    const c = colAt(e.clientX);
    // Inside an existing range, a drag PANS it (DevTools' gesture);
    // outside, it brushes a new one. Read off the column, not off an
    // overlay — the overlay would steal hover from the very columns
    // the reader just selected.
    const inside = ctxRange && cols[c].i1 >= ctxRange.i0 && cols[c].i0 <= ctxRange.i1;
    if (handle) drag = { kind: 'resize', edge: handle.dataset.edge, moved: true };
    else if (inside) drag = { kind: 'pan', at: c, base: { i0: ctxRange.i0, i1: ctxRange.i1 }, moved: false };
    else drag = { kind: 'new', anchor: c, moved: false };
    try { tracks.setPointerCapture(e.pointerId); } catch (err) { /* no capture: the move handler still works */ }
    e.preventDefault();
  });
  tracks.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const c = colAt(e.clientX);
    if (drag.kind === 'new') {
      // A click is not a drag: a 1-column wiggle must still pin.
      if (!drag.moved && c === drag.anchor) return;
      drag.moved = true;
      setRange(drag.anchor, c);
    } else if (drag.kind === 'resize') {
      // Resizing from an edge: the OTHER edge is the anchor.
      const anchor = drag.edge === 'l' ? ctxRange.i1 : ctxRange.i0;
      const lo = Math.min(anchor, cols[c][drag.edge === 'l' ? 'i0' : 'i1']);
      const hi = Math.max(anchor, cols[c][drag.edge === 'l' ? 'i0' : 'i1']);
      ctxRange = { i0: lo, i1: hi };
      paintBrush();
    } else if (drag.kind === 'pan') {
      const d = cols[c].i0 - cols[drag.at].i0;
      if (!d) return;
      drag.moved = true;
      const w = drag.base.i1 - drag.base.i0;
      let i0 = Math.max(0, Math.min(steps.length - 1 - w, drag.base.i0 + d));
      ctxRange = { i0, i1: i0 + w };
      paintBrush();
    }
  });
  const endDrag = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    try { tracks.releasePointerCapture(e.pointerId); } catch (err) { /* never captured */ }
    if (!d.moved && (d.kind === 'new' || d.kind === 'pan')) {
      // A plain click PINS the column (and un-pins it on a second
      // click) — the brush is for ranges, the click is for one step.
      // True inside the range too: a click there is still a click.
      const id = cols[d.kind === 'new' ? d.anchor : d.at].s.pairId;
      ctxPinned = ctxPinned === id ? null : id;
      renderContextView(t);
      return;
    }
    // A finished brush changes what the stream/events decks count, so
    // the deck (and only the deck) is rebuilt here.
    renderContextView(t);
  };
  tracks.addEventListener('pointerup', endDrag);
  tracks.addEventListener('pointercancel', endDrag);

  // Wheel zooms around the cursor; shift+wheel is left to the browser
  // (native horizontal scroll). Zoom is a WIDTH change on the track —
  // the columns are flex:1, so nothing re-renders.
  const applyZoom = () => {
    tracks.setAttribute('style', ctxTrackStyle(N));
    const z = document.getElementById('cx-ov-z');
    if (z) z.textContent = ctxZoom > 1 ? ctxZoom.toFixed(1) + '×' : 'fit';
  };
  wireWheelZoom(scroll, tracks, {
    max: CTX_ZOOM_MAX,
    get: () => ctxZoom,
    set: (z) => { ctxZoom = z; },
    apply: applyZoom,
  });
  contextEl.querySelectorAll('[data-cxzoomb]').forEach(b => b.addEventListener('click', () => {
    const k = b.dataset.cxzoomb;
    if (k === 'fit') { ctxZoom = 1; ctxRange = null; applyZoom(); renderContextView(t); return; }
    ctxZoom = Math.max(1, Math.min(CTX_ZOOM_MAX, ctxZoom * (k === 'in' ? 1.5 : 1 / 1.5)));
    applyZoom();
  }));
}
