// ---- Requests list ----

function shortUrl(u) {
  try {
    const url = new URL(u);
    return (url.hostname === 'api.anthropic.com' ? '' : url.hostname) + url.pathname;
  } catch { return String(u); }
}

// The newest model call is the one whose cache deadline still means
// anything (later hits refresh the TTL) — its ≡ chip may say "expired",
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

function chipsHtml(pair) {
  const chips = summarizePair(pair, pair._cat, { newest: pair.id === newestMessagesId(), now: Date.now() });
  // Usage/credits chips carry account identity — mask them for screen
  // sharing (hover reveals). data-mask is inert until body.masked is on.
  const mask = pair._cat === 'usage' ? ' data-mask="usage"' : '';
  return chips.map(c =>
    '<span class="' + (c.c || '') + '"' + (c.title ? ' title="' + escapeHtml(c.title) + '"' : '') + mask + '>' + escapeHtml(c.t) + '</span>'
  ).join('');
}

// Sizes are memoized on the pair — estimating an un-stamped pair means
// stringifying a potentially-megabyte body, too heavy per re-render.
function sizesOf(p) {
  if (!p._sizes) p._sizes = extractSizes(p);
  return p._sizes;
}

// Tips read as a title then key: value lines — the panel lays those out
// as a two-column grid with mono values (item 13), so two numbers on
// two lines can be compared instead of parsed out of a sentence.
function sizeTitle(s) {
  return 'transfer\n' +
    'request: ' + s.up.toLocaleString() + ' B\n' +
    'response: ' + s.down.toLocaleString() + ' B' +
    (s.exact ? '' : '\n---\nestimated from the decoded trace \u2014 this pair was captured before 0.17 stamped wire byte counts');
}

function sizeCell(pair) {
  const s = sizesOf(pair);
  // Tunnel rows already carry their byte counts in the tunnel chip.
  if (!s || s.tunneled) return '<span class="size"></span>';
  const bits = [];
  if (s.up > 0) bits.push('\u2191' + fmtBytes(s.up));
  if (s.down > 0) bits.push('\u2193' + fmtBytes(s.down));
  if (!bits.length) return '<span class="size"></span>';
  return '<span class="size" title="' + escapeHtml(sizeTitle(s)) + '">' + bits.join(' ') + '</span>';
}

// Latency is read once per pair and kept: the ttft column and the pen
// stroke are two readings of the same wire fact.
function latOf(p) {
  if (p._lat === undefined) p._lat = extractLatency(p) || null;
  return p._lat;
}

// The PEN: the row's own stroke on a shared scale. Full-scale
// deflection is 30s of wall-clock — a fixed reference, so two rows are
// comparable across the whole list and across traces; anything longer
// pins at full width and says so in the tooltip. The light head is the
// wait for the first token, the solid tail the streaming that followed.
const PEN_FULL_MS = 30000, PEN_W = 42;
function penCell(pair, cat) {
  const d = pair.duration || 0;
  if (!(d > 0)) return '<span class="pen"></span>';
  const w = Math.max(2, Math.min(PEN_W, PEN_W * d / PEN_FULL_MS));
  const lat = latOf(pair);
  const t = lat && lat.isToken ? Math.max(0, Math.min(d, lat.ttftMs)) : 0;
  const wt = t > 0 ? Math.min(w, Math.max(1, w * t / d)) : 0;
  const tip = 'duration\n' +
    'total: ' + fmtSpan(d) + '\n' +
    (wt ? 'first token: ' + fmtMs(t) + '\n' : '') +
    'scale: 30s is full width' + (d > PEN_FULL_MS ? ' — this row pinned' : '');
  return '<span class="pen" style="--cat:' + cat.color + '" title="' + escapeHtml(tip) + '">' +
    (wt ? '<i class="wait" style="left:0;width:' + wt.toFixed(1) + 'px"></i>' : '') +
    '<i style="left:' + wt.toFixed(1) + 'px;width:' + (w - wt).toFixed(1) + 'px"></i></span>';
}

// First-token delay as its own right-aligned wire column (row order:
// pen · content chips · sizes · ttft · duration · time). Empty when the
// pair never streamed a token event.
function ttftCell(pair) {
  const lat = latOf(pair);
  if (!lat || !lat.isToken) return '<span class="ttft"></span>';
  return '<span class="ttft" title="' + escapeHtml('time to first streamed token\n' +
    'ttft: ' + fmtMs(lat.ttftMs) +
    (lat.pct != null ? '\nshare: ' + lat.pct + '% of ' + fmtMs(lat.totalMs) + ' wall-clock' : '')) + '">' +
    escapeHtml(fmtMs(lat.ttftMs)) + '</span>';
}

function appendPair(pair, live) {
  const div = document.createElement('div');
  try {
    const { request, response, duration } = pair;
    const status = response ? response.status : 'ERR';
    const cat = CAT_BY_ID[pair._cat] || CAT_BY_ID.other;
    div.className = 'pair' + (pair.id === detailId ? ' selected' : '') + (pair.prior ? ' prior' : '') +
      (selMode && selIds.has(pair.id) ? ' sel' : '');
    div.dataset.id = pair.id;
    const when = new Date(request.timestamp * 1000);
    div.innerHTML =
      '<a class="pair-header" href="#/p/' + encodeURIComponent(pair.id) + '" title="' + escapeHtml(request.url) + '">' +
        penCell(pair, cat) +
        '<span class="method">' + escapeHtml(request.method) + '</span>' +
        '<span class="status-code ' + getStatusClass(response && response.status) + '">' + escapeHtml(status) + '</span>' +
        '<span class="cat-badge" style="--cat:' + cat.color + '">' + cat.label + '</span>' +
        (pair.prior ? '<span class="prior-badge" title="from ' + escapeHtml(pair.prior) + '">prev</span>' : '') +
        '<span class="url">' + escapeHtml(shortUrl(request.url)) + '</span>' +
        '<span class="sum">' + chipsHtml(pair) + '</span>' +
        sizeCell(pair) +
        ttftCell(pair) +
        '<span class="duration" title="' + escapeHtml(duration) + 'ms">' + formatDuration(duration) + '</span>' +
        '<span class="time" title="' + fmtDateTime(when) + '">' + (pair.prior ? fmtDateTime(when) : fmtTime(when)) + '</span>' +
      '</a>';
  } catch (e) {
    div.className = 'pair';
    div.innerHTML = brokenItem('request', pair && pair.id, e);
  }
  if (live) div.classList.add('arrived');
  pairsEl.appendChild(div);
}

// The wait between two requests, folded and named. Below the fold
// threshold nothing is drawn (a dense list must not spend a row on two
// seconds of nothing); at or above it the blank becomes one hatched
// band that says how long the wire was quiet — the same 2-minute
// threshold the trajectory bar folds idle at.
const GAP_FOLD_MS = 120000;
// The end of the newest row on the page, so a pair landing after a long
// quiet stretch draws its own band instead of waiting for a re-render.
let lastRowEnd = 0;
function appendGap(ms, fromMs, toMs) {
  if (ms < GAP_FOLD_MS) return;
  const div = document.createElement('div');
  div.className = 'gap-row';
  div.title = fmtDateTime(new Date(fromMs)) + ' → ' + fmtDateTime(new Date(toMs)) +
    '\nnothing on the wire';
  div.innerHTML = '<span>' + escapeHtml(fmtSpan(ms)) + ' with nothing on the wire</span>';
  pairsEl.appendChild(div);
}

function render() {
  renderCats();
  renderCtx();
  renderStats();
  priorToggle.classList.toggle('avail', pairs.some(p => p.prior));
  requestsDirty = true;
  if (view !== 'requests') return;
  requestsDirty = false;
  pairsEl.innerHTML = '';
  if (pairs.length === 0) {
    pairsEl.innerHTML = '<div class="empty">Waiting for requests...' +
      '<div class="empty-hint"><kbd>j</kbd> <kbd>k</kbd> walk requests \u00b7 <kbd>/</kbd> filter \u00b7 <kbd>Esc</kbd> close</div></div>';
    return;
  }
  let any = false;
  lastRowEnd = 0;
  for (const p of pairs) {
    if (!passesFilters(p)) continue;
    const start = (p.request.timestamp || 0) * 1000;
    if (lastRowEnd && start > lastRowEnd) appendGap(start - lastRowEnd, lastRowEnd, start);
    lastRowEnd = start + (p.duration || 0);
    appendPair(p); any = true;
  }
  if (!any) {
    pairsEl.innerHTML = '<div class="empty">No requests match this filter.</div>';
    return;
  }
  if (autoScroll && !detailId) pairsEl.scrollTop = pairsEl.scrollHeight;
  markSelected();
}
