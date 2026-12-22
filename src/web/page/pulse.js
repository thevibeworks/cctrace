// ---- The live STATUS BAR (items 1 + 4) ----
// Two facts, always: what this session is doing right now, and how much
// of the prompt-cache window is left. The old strip said "Last
// response" and a tiny hold-until — a label about the past, not a
// state. State comes off the wire: a start frame the server sent with
// no pair for it yet IS "in flight"; a last reply that stopped on
// tool_use with nothing since IS "waiting on tools"; anything else is
// idle, counting since the last response.
// Live pages only — a snapshot has no now (ui.md: never pretend). This
// is also the one surface that may COUNT DOWN: it re-renders every
// second, so it cannot go stale the way a rendered page can, which is
// why every OTHER deadline on this page stays absolute wall-clock.
let pulsePair = null;
let pulseAction = '';
function pulseState() {
  let oldest = 0, start = null;
  openStarts.forEach((s) => {
    const ms = (s && s.ts ? s.ts : 0) * 1000;
    if (ms && (!oldest || ms < oldest)) { oldest = ms; start = s; }
  });
  if (oldest) return { kind: 'flight', since: oldest, start };
  const p = lastModelPair;
  if (!p) return { kind: 'none', since: 0 };
  const ci = p._ci || (p._ci = extractCallInfo(p));
  return { kind: ci.stopReason === 'tool_use' ? 'tools' : 'idle', since: pairEndMs(p) };
}
// Elapsed reads coarse ("12s", "3m 20s", "1h 04m"); the cache clock
// reads mm:ss, because under five minutes the seconds are the point.
function pulseElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60), sec = s % 60;
  if (m < 60) return m + 'm ' + (sec < 10 ? '0' : '') + sec + 's';
  const h = Math.floor(m / 60), mm = m % 60;
  return h + 'h ' + (mm < 10 ? '0' : '') + mm + 'm';
}
function pulseClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60), sec = s % 60;
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}
function renderPulse() {
  if (IS_READING || !pulseEl) return;
  const st = pulseState();
  const now = Date.now();
  const p = lastModelPair;
  if (p && pulsePair !== p) {
    pulsePair = p;
    pulseAction = '';
    try { pulseAction = turnToolLabel({ role: 'assistant', blocks: responseBlocks(p) }) || ''; } catch (_) {}
  }
  let cls = 'p-idle', label = 'idle', detail = '', tip = '';
  if (st.kind === 'none') {
    label = 'no model call yet';
    tip = 'live status\nNothing has reached /v1/messages on this run yet.';
  } else if (st.kind === 'flight') {
    cls = 'p-flight';
    label = 'working…';
    detail = pulseElapsed(now - st.since);
    tip = 'live status\nA model call was forwarded and has not answered yet \u2014 the counter is its wall-clock so far.';
  } else if (st.kind === 'tools') {
    cls = 'p-tools';
    label = 'waiting on tools';
    detail = pulseElapsed(now - st.since);
    tip = 'live status\nThe last reply stopped on tool_use and nothing has come back since \u2014 the harness is running its tools.';
  } else {
    detail = pulseElapsed(now - st.since);
    tip = 'live status\nSince the newest response landed. Nothing is on the wire.';
  }
  // An active request owns its identity, including the first call and
  // model switches. Never label it with a previous response's model.
  const model = st.start ? st.start.model : p ? (p._ci || (p._ci = extractCallInfo(p))).model : '';
  const eff = st.start ? st.start.effort : p ? extractEffort(p.request.body) : null;
  let html = '<span class="p-state ' + cls + '" data-tip="' + escapeHtml(tip) + '">' +
    '<span class="p-dot" aria-hidden="true"></span>' +
    (model ? '<span class="p-model" title="' + escapeHtml(model) + '">' + escapeHtml(model) + '</span>' : '') +
    (eff ? effortHtml(eff.v, eff.title) : '') +
    '<span class="p-label">' + escapeHtml(label) + '</span>' +
    (detail ? '<span class="p-t">' + escapeHtml(detail) + '</span>' : '') + '</span>';
  if (st.kind === 'tools' && pulseAction) html += '<span class="p-act">' + pulseAction + '</span>';
  html += '<span class="p-gap"></span>';
  // The prompt-cache window, DRAINING. Only the newest model call's
  // deadline means anything (every later hit refreshes the TTL), which
  // is the same rule the requests list's ≡ chip follows.
  const cc = p ? summarizeCache(p._ci || (p._ci = extractCallInfo(p)), p.request.body, pairEndMs(p)) : null;
  if (cc && cc.expiresAt) {
    const span = Math.max(1, cc.expiresAt - pairEndMs(p));
    const left = cc.expiresAt - now;
    const pct = Math.max(0, Math.min(100, (left / span) * 100));
    const cstate = left <= 0 ? 'p-exp' : left < 300000 ? 'p-warn' : 'p-ok';
    html += '<span class="p-cache ' + cstate + '" data-tip="' + escapeHtml(cc.title +
        '\n---\nthe newest model call\u2019s cache window \u2014 a later hit refreshes it') + '">' +
      '<span class="p-clabel">cache</span>' +
      '<span class="p-bar"><span class="p-fill" style="width:' + pct.toFixed(1) + '%"></span></span>' +
      '<span class="p-left">' + (left <= 0 ? 'expired' : pulseClock(left)) + '</span></span>';
  }
  if (pulseEl.dataset.content !== html) { pulseEl.dataset.content = html; pulseEl.innerHTML = html; }
}
let expFlipped = false;
if (!IS_SNAPSHOT && !IS_VIEW) {
  document.body.classList.add('pulse-on');
  renderPulse();
  setInterval(() => {
    renderPulse();
    // When the newest deadline passes, re-render once so the requests
    // list's "· expired" marker appears without a reload.
    const p = lastModelPair;
    if (p && p._ci) {
      const cc = summarizeCache(p._ci, p.request.body, pairEndMs(p));
      if (cc && cc.expiresAt) {
        const past = Date.now() > cc.expiresAt;
        if (past && !expFlipped) { expFlipped = true; render(); }
        if (!past) expFlipped = false;
      }
    }
  }, 1000);
}

renderCats();
// Offline snapshot: if pairs are embedded (static export), load them and
// skip the WebSocket. Otherwise connect live.
if (IS_SNAPSHOT) {
  bootSay('opening ' + window.__PAIRS__.length.toLocaleString() + ' requests');
  for (const p of window.__PAIRS__) ingestPair(p);
  bootDone();
  statusEl.textContent = 'snapshot';
  statusEl.className = 'status snapshot';
  autoScroll = false;
  autoScrollBtn.classList.remove('active');
} else {
  if (IS_VIEW) {
    // Reading a finished trace: no auto-tail, the document opens where
    // documents open. The socket still loads the pairs.
    statusEl.textContent = 'view';
    statusEl.className = 'status snapshot';
    autoScroll = false;
    autoScrollBtn.classList.remove('active');
  }
  connect();
}
render();
route();
