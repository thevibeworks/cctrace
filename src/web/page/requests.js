// ---- The request list ----
// A table: one line per request, columns that align under a header, grouped
// under the ask the request served. The conversation's model calls lead;
// background traffic is counted and one click away (renderCats).

function shortUrl(u) {
  try {
    const url = new URL(u);
    return (url.hostname === 'api.anthropic.com' ? '' : url.hostname) + url.pathname;
  } catch { return String(u); }
}

// The newest model call is the one whose cache deadline still means
// anything (later hits refresh the TTL) — its cache cell may say "expired",
// computed at render time, never a ticking countdown.
function newestMessagesId() {
  for (let i = pairs.length - 1; i >= 0; i--) if (pairs[i]._cat === 'messages') return pairs[i].id;
  return null;
}

// Workspace root for path display: the page's own project metadata when
// it has one, else the cwd the traced CLI stated on the wire (system/env
// text, precise shapes only — see cwdFromText). Cached; rescans on new
// pairs until found. null = unknown, previews keep full paths honestly.
let _ws = null, _wsScan = -1;
function wsRoot() {
  if (META.projectPath) return META.projectPath;
  if (_ws !== null || _wsScan === pairs.length) return _ws;
  _wsScan = pairs.length;
  let seen = 0;
  for (const p of pairs) {
    if (p._cat !== 'messages') continue;
    if (++seen > 3) break;
    const req = (p.request && p.request.body) || {};
    const texts = [];
    if (typeof req.system === 'string') texts.push(req.system);
    else if (Array.isArray(req.system)) for (const b of req.system) if (b && typeof b.text === 'string') texts.push(b.text);
    if (typeof req.instructions === 'string') texts.push(req.instructions);
    const items = openaiInput(req);
    for (let i = 0; i < items.length && i < 12; i++) {
      const it = items[i];
      if (!it || it.type !== 'message') continue;
      const c = it.content;
      if (typeof c === 'string') texts.push(c);
      else if (Array.isArray(c)) for (const part of c) if (part && typeof part.text === 'string') texts.push(part.text);
    }
    for (const t of texts) { const c = cwdFromText(t); if (c) { _ws = c; return _ws; } }
  }
  return _ws;
}

// Sizes and latency are memoized on the pair: estimating an un-stamped pair
// means stringifying a potentially-megabyte body.
function sizesOf(p) {
  if (!p._sizes) p._sizes = extractSizes(p);
  return p._sizes;
}
function latOf(p) {
  if (p._lat === undefined) p._lat = extractLatency(p) || null;
  return p._lat;
}
function transferTip(p) {
  const s = sizesOf(p);
  if (!s || s.tunneled) return '';
  return '\nsent: ' + s.up.toLocaleString() + ' B\nreceived: ' + s.down.toLocaleString() + ' B' + (s.exact ? '' : ' (estimated)');
}

// ---- where a request sits ----
// Every model call belongs to a thread and has an address in it; every other
// request falls inside the ask that was running when it left.
let placeCache = { key: '', at: {}, marks: [] };
function places() {
  const key = sessionRevision + ':' + pairs.length;
  if (placeCache.key === key) return placeCache;
  const at = {}, marks = [], said = {};
  for (const t of fullThreads()) {
    const addr = threadAddr(t);
    // A side request has no place in the conversation, so no address.
    for (const id of t.pairIds || []) at[id] = Object.assign({ thread: t }, t.kind === 'utility' ? {} : addr.byPair[id] || {});
    if (t.kind !== 'chat') continue;
    Object.assign(said, addr.saidBy);
    for (const L of addr.loops) if (L.t0) marks.push({ t: L.t0, key: t.key, head: L.head, ord: L.ord, text: L.text, injected: L.injected, steps: L.steps, cost: L.cost });
  }
  marks.sort((a, b) => a.t - b.t);
  const markOf = {};
  marks.forEach((m, i) => { markOf[m.key + '#' + m.ord] = i; });
  placeCache = { key, at, marks, markOf, said };
  return placeCache;
}
function markAt(ms) {
  const marks = places().marks;
  let lo = 0, hi = marks.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (marks[mid].t <= ms + 0.5) lo = mid + 1; else hi = mid; }
  return lo - 1;
}

// What a model call DID, in the words the outline uses: its first line of
// text, else the tools it called.
function callSubject(p) {
  if (p._subj === undefined) {
    p._subj = '';
    try { p._subj = stepLabel({ role: 'assistant', blocks: responseBlocks(p) }); } catch (_) {}
  }
  return p._subj;
}

const RQ_COLS = [
  ['rq-addr', 'Step', 'The address of the request in its thread: ask, then step'],
  ['rq-what', 'Request', ''],
  ['rq-model', 'Model', ''],
  ['rq-n rq-in', 'In', 'Prompt tokens: uncached, cache read and cache written. Bytes sent, for requests that are not model calls'],
  ['rq-n rq-out', 'Out', 'Output tokens. Bytes received, for requests that are not model calls'],
  ['rq-n rq-cache', 'Cached', 'Share of the prompt that was read from cache'],
  ['rq-n rq-cost', 'Cost', 'Estimated at list price'],
  ['rq-n rq-ttft', 'First token', 'Time to the first streamed token'],
  ['rq-n rq-dur', 'Time', 'Duration. The bar is drawn on a 30s scale; its light part is the wait for the first token'],
  ['rq-n rq-at', 'At', ''],
];
function rqHead() {
  return '<div class="rq rq-head">' + RQ_COLS.map(([cls, label, tip]) =>
    '<span class="' + cls + '"' + (tip ? ' title="' + escapeHtml(label + '\n' + tip) + '"' : '') + '>' + label + '</span>').join('') + '</div>';
}

// The pen: the row's own stroke on a shared scale, so a slow request is seen
// before it is read. 30s is full width and anything longer pins there.
const PEN_FULL_MS = 30000, PEN_W = 40;
function penCell(pair, cat) {
  const d = pair.duration || 0;
  if (!(d > 0)) return '<span class="pen"></span>';
  const w = Math.max(2, Math.min(PEN_W, PEN_W * d / PEN_FULL_MS));
  const lat = latOf(pair);
  const t = lat && lat.isToken ? Math.max(0, Math.min(d, lat.ttftMs)) : 0;
  const wt = t > 0 ? Math.min(w, Math.max(1, w * t / d)) : 0;
  return '<span class="pen" style="--cat:' + cat.color + '">' +
    (wt ? '<i class="wait" style="width:' + wt.toFixed(1) + 'px"></i>' : '') +
    '<i style="width:' + (w - wt).toFixed(1) + 'px"></i></span>';
}

// The small print beside a subject: only what is out of the ordinary.
function rowNotes(pair, m) {
  const out = [];
  const status = pair.response ? pair.response.status : 0;
  if (!pair.response) out.push(['err', 'no response', '']);
  else if (status >= 400) out.push(['err', String(status), (pair.response.body && pair.response.body.error && pair.response.body.error.type) || 'HTTP ' + status]);
  if (m && m.error && status < 400) out.push(['err', m.error, '']);
  if (m && m.stopReason && m.stopReason !== 'end_turn' && m.stopReason !== 'tool_use') out.push(['warn', m.stopReason, 'stop reason']);
  if (pair.response && pair.response.truncated) out.push(['warn', 'stopped early', 'The stream ended before completion; what arrived was captured']);
  return out.map(([cls, t, tip]) => '<span class="rq-note ' + cls + '"' + (tip ? ' title="' + escapeHtml(tip) + '"' : '') + '>' + escapeHtml(t) + '</span>').join('');
}

function modelCells(pair, place) {
  const m = pair._ci || (pair._ci = extractCallInfo(pair));
  const prompt = (m.input || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0);
  const sc = stepCost(pair);
  const eff = extractEffort(pair.request.body);
  let cc = summarizeCache(m, pair.request.body, pair.response && typeof pair.response.timestamp === 'number' ? pair.response.timestamp * 1000 : null);
  let cache = '', ccls = '', ctip = '';
  if (cc) {
    const pct = prompt ? Math.round((m.cacheRead || 0) / prompt * 100) : 0;
    // Only the newest model call's deadline still means anything (every
    // later hit refreshed the clock), computed at render, never ticking.
    const expired = cc.expiresAt && pair.id === newestMessagesId() && Date.now() > cc.expiresAt;
    cache = expired ? 'expired' : cc.kind === 'miss' ? 'miss' : pct + '%';
    ccls = expired || cc.c !== 'ok' ? ' warn' : '';
    ctip = cc.title + (expired ? '\nIts hold time has passed: resuming now writes the prefix again.' : '');
  }
  const t = place.thread;
  const who = t && t.kind !== 'chat' ? '<span class="rq-who">' + escapeHtml(t.kind === 'agent' ? (t.label || 'subagent') : (t.label || t.kind)) + '</span>' : '';
  const subject = callSubject(pair) || escapeHtml(shortUrl(pair.request.url));
  return '<span class="rq-what">' + who + '<span class="rq-s">' + subject + '</span>' + rowNotes(pair, m) + '</span>' +
    '<span class="rq-model" title="' + escapeHtml(String(m.model || '')) + '">' + escapeHtml(shortModel(m.model || '')) + (eff ? ' <span class="rq-eff">' + escapeHtml(eff.v) + '</span>' : '') + '</span>' +
    '<span class="rq-n rq-in" title="' + escapeHtml('prompt\ntotal: ' + prompt.toLocaleString() + '\nuncached: ' + (m.input || 0).toLocaleString() + '\ncache read: ' + (m.cacheRead || 0).toLocaleString() + '\ncache write: ' + (m.cacheWrite || 0).toLocaleString() + transferTip(pair)) + '">' + (prompt ? fmtCompact(prompt) : '') + '</span>' +
    '<span class="rq-n rq-out" title="' + escapeHtml('output\ntokens: ' + (m.output || 0).toLocaleString() + (m.thinking ? '\nthinking: ' + m.thinking.toLocaleString() : '')) + '">' + (m.output ? fmtCompact(m.output) : '') + '</span>' +
    '<span class="rq-n rq-cache' + ccls + '"' + (ctip ? ' title="' + escapeHtml(ctip) + '"' : '') + '>' + escapeHtml(cache) + '</span>' +
    '<span class="rq-n rq-cost"' + (sc && sc.total > 0 ? ' title="' + escapeHtml(costTitle(sc)) + '"' : '') + '>' + (sc && sc.total > 0 ? escapeHtml(columnCost(sc.total)) : '') + '</span>';
}

// Anything that is not a model call: the wire's own words, and bytes where
// the model calls have tokens.
function plainCells(pair, cat) {
  const chips = summarizePair(pair, pair._cat, { now: Date.now() });
  const mask = pair._cat === 'usage' ? ' data-mask="usage"' : '';
  const s = sizesOf(pair);
  return '<span class="rq-what"><i class="cat-dot" style="--cat:' + cat.color + '" title="' + escapeHtml(cat.label) + '"></i>' +
      '<span class="rq-url mono">' + escapeHtml(pair.request.method) + ' ' + escapeHtml(shortUrl(pair.request.url)) + '</span>' +
      chips.map(c => '<span class="rq-note ' + (c.c === 'model' ? '' : c.c || '') + '"' + (c.title ? ' title="' + escapeHtml(c.title) + '"' : '') + mask + '>' + escapeHtml(c.t) + '</span>').join('') + '</span>' +
    '<span class="rq-model rq-cat">' + escapeHtml(cat.label) + '</span>' +
    '<span class="rq-n rq-in rq-bytes">' + (s && !s.tunneled && s.up > 0 ? fmtBytes(s.up) : '') + '</span>' +
    '<span class="rq-n rq-out rq-bytes">' + (s && !s.tunneled && s.down > 0 ? fmtBytes(s.down) : '') + '</span>' +
    '<span class="rq-n rq-cache"></span><span class="rq-n rq-cost"></span>';
}

function appendPair(pair) {
  const div = document.createElement('div');
  try {
    const { request, response, duration } = pair;
    const cat = CAT_BY_ID[pair._cat] || CAT_BY_ID.other;
    const place = places().at[pair.id] || {};
    div.className = 'pair' + (pair.id === stepId ? ' selected' : '') + (pair.prior ? ' prior' : '') +
      (selMode && selIds.has(pair.id) ? ' sel' : '');
    div.dataset.id = pair.id;
    const when = new Date(request.timestamp * 1000);
    const lat = latOf(pair);
    div.innerHTML =
      '<a class="rq" href="#/p/' + encodeURIComponent(pair.id) + '">' +
        '<span class="rq-addr">' + (place.thread && place.thread.kind === 'agent' ? UI_ICONS.gitBranch : '') + addrStr(place.ord, place.step) + '</span>' +
        (pair._cat === 'messages' ? modelCells(pair, place) : plainCells(pair, cat)) +
        '<span class="rq-n rq-ttft">' + (lat && lat.isToken ? escapeHtml(fmtMs(lat.ttftMs)) : '') + '</span>' +
        '<span class="rq-n rq-dur">' + penCell(pair, cat) + (response ? escapeHtml(fmtSpan(duration || 0)) : '') + '</span>' +
        '<span class="rq-n rq-at" title="' + fmtDateTime(when) + (pair.prior ? '\nfrom ' + escapeHtml(pair.prior) : '') + '">' + fmtTime(when) + '</span>' +
      '</a>';
  } catch (e) {
    div.className = 'pair';
    div.innerHTML = brokenItem('request', pair && pair.id, e);
  }
  pairsEl.appendChild(div);
}

// A wait of two minutes or more is a line that names it: a list that closes
// the gap silently makes an hour of nothing look like the next row.
const GAP_FOLD_MS = 120000;
let lastRowEnd = 0;
function appendGap(ms) {
  if (ms < GAP_FOLD_MS) return;
  const div = document.createElement('div');
  div.className = 'gap-row';
  div.innerHTML = '<span>' + escapeHtml(fmtSpanCoarse(ms)) + ' with nothing on the wire</span>';
  pairsEl.appendChild(div);
}

// The ask a run of rows served, as the table's own section head: its number
// and words on the left, what it came to on the right.
let lastMark = null;
let shownMarks = new Set();
function markMeta(m) {
  return m.steps + ' step' + (m.steps === 1 ? '' : 's') + (m.cost > 0 ? ' \u00b7 ' + columnCost(m.cost) : '');
}
// The ask a row belongs under. A step knows its own, so two conversations
// that ran at once are never filed under each other; anything else goes
// under whichever ask is open.
function markFor(p, start) {
  const pl = places().at[p.id];
  if (pl && pl.ord != null && pl.thread.kind === 'chat') return places().markOf[pl.thread.key + '#' + pl.ord];
  const i = markAt(start), marks = places().marks;
  const open = lastMark == null ? null : marks[lastMark];
  return open && marks[i] && marks[i].key !== open.key ? lastMark : i;
}
function appendMark(i) {
  if (i === lastMark) {
    const all = pairsEl.querySelectorAll('.rq-turn[data-mark="' + i + '"] .rq-meta');
    const el = all[all.length - 1];
    if (el && i >= 0) el.textContent = markMeta(places().marks[i]);
    return;
  }
  lastMark = i;
  const m = i >= 0 ? places().marks[i] : null;
  if (!m) return; // before the first ask there is nothing to file a row under
  const div = document.createElement('div');
  // Two conversations at once take turns on the wire. An ask that comes back
  // is one thin line that says where the rows belong, not its heading again.
  const again = shownMarks.has(i);
  shownMarks.add(i);
  div.className = 'rq-turn' + (m.injected ? ' inj' : '') + (again ? ' again' : '');
  div.dataset.mark = String(i);
  div.innerHTML = '<a href="' + threadHash(m.key) + '/~' + addrStr(m.ord) + '" title="Read this ask in Session"><span class="rq-addr"><b>' + addrStr(m.ord) + '</b></span>' +
    '<span class="rq-ask">' + escapeHtml(promptLine(m.text) || (m.head == null ? 'The prompt is not in this trace' : 'No text')) + '</span></a><span class="rq-meta">' + escapeHtml(markMeta(m)) + '</span>';
  pairsEl.appendChild(div);
}

// The words typed mid-run stand above the request that took them along.
function appendSaid(id) {
  const pl = places().at[id];
  const div = document.createElement('div');
  div.className = 'rq-turn said';
  div.innerHTML = '<a href="' + threadHash(pl.thread.key) + '/~' + addrStr(pl.ord, pl.step) + '" title="Read it in Session"><span class="rq-addr"><b></b></span><span class="rq-ask">' +
    escapeHtml(promptLine(places().said[id])) + '</span></a><span class="rq-meta">you stepped in</span>';
  pairsEl.appendChild(div);
}

function appendRow(p) {
  const start = (p.request.timestamp || 0) * 1000;
  if (lastRowEnd && start > lastRowEnd) appendGap(start - lastRowEnd);
  lastRowEnd = Math.max(lastRowEnd, start + (p.duration || 0));
  appendMark(markFor(p, start));
  if (places().said[p.id]) appendSaid(p.id);
  appendPair(p);
}
function appendLive(p) {
  if (!pairsEl.querySelector('.rq-head')) { render(); return; }
  appendRow(p, true);
  if (autoScroll && !detailId) pairsEl.scrollTop = pairsEl.scrollHeight;
}

function render() {
  renderCats();
  renderCtx();
  renderStats();
  priorToggle.hidden = !pairs.some(p => p.prior);
  requestsDirty = true;
  if (view !== 'requests') return;
  requestsDirty = false;
  lastRowEnd = 0;
  lastMark = null;
  shownMarks = new Set();
  if (pairs.length === 0) {
    pairsEl.innerHTML = '<div class="empty">Waiting for the first request</div>';
    return;
  }
  const list = visibleList();
  if (!list.length) {
    pairsEl.innerHTML = '<div class="empty">' + (filter || activeCat !== 'all' ? 'No request matches this filter' : 'No model calls yet') + '</div>';
    return;
  }
  pairsEl.innerHTML = rqHead();
  for (const p of list) appendRow(p);
  if (autoScroll && !detailId && !stepId) pairsEl.scrollTop = pairsEl.scrollHeight;
  markSelected();
}
