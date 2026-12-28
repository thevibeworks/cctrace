// ---- The live line ----
// What the run is doing now, read left to right from one corner: the state
// and how long it has lasted, how fast the reply is coming, how long the
// cache stays warm, then who answers and on whose account. Every slot keeps
// its place and its width, so a glance finds it without searching.
//
// State comes off the wire: a start frame with no pair for it yet IS in
// flight; a last reply that stopped on tool_use with nothing since IS waiting
// on tools; anything else is idle. While a reply streams the figures are
// estimates and wear \u2248 (src/live-rate.ts); when it lands they are the bill's.
// Live pages only: a snapshot has no now. This is the one surface that counts
// down, because it redraws every second.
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
function fmtRate(n) { return (n >= 10 ? Math.round(n) : n.toFixed(1)) + ' tok/s'; }
// A reply's speed so far, by the same clock as the finished one's
// (streamRate). Under a second of stream, or with thinking nobody measured in
// it, there is no honest figure.
function liveRate(c) { return c && !c.blind && c.spanMs >= 1000 && c.tokens > 0 ? c.tokens * 1000 / c.spanMs : 0; }
const PHASES = { waiting: 'Waiting', thinking: 'Thinking', writing: 'Writing', tool: 'Calling' };
function phaseOf(c) { return !c ? 'Working' : c.phase === 'tool' && c.tool ? 'Calling ' + c.tool : PHASES[c.phase] || 'Working'; }
const QUIET_MS = 5000;
// The line redraws twice a second, under a pointer that may be resting on it:
// a slot that stays keeps its element, so its tip neither dies nor goes stale.
function paintSlots(slots) {
  const html = (x) => '<span class="p-slot ' + x.cls + '"' + (x.tip ? ' data-tip="' + escapeHtml(x.tip) + '"' : '') + (x.mask ? ' data-mask="' + x.mask + '"' : '') + '>' + x.html + '</span>';
  const now = slots.map(x => x.cls.split(' ')[0]).join(' ');
  if (!pulseEl.children || pulseEl.dataset.slots !== now || pulseEl.children.length !== slots.length) {
    pulseEl.dataset.slots = now;
    pulseEl.innerHTML = slots.map(html).join('');
    return;
  }
  slots.forEach((x, i) => {
    const el = pulseEl.children[i], cls = 'p-slot ' + x.cls;
    if (el.className !== cls) el.className = cls;
    if (el._html !== x.html) { el._html = x.html; el.innerHTML = x.html; }
    if ((el.dataset.tip || '') !== (x.tip || '')) { if (x.tip) el.dataset.tip = x.tip; else delete el.dataset.tip; tipFresh(el); }
  });
}
const slotVal = (value, label) => (label ? '<span class="p-k">' + label + '</span>' : '') + '<span class="p-v">' + escapeHtml(value) + '</span>';
function renderPulse() {
  if (IS_READING || !pulseEl) return;
  const st = pulseState();
  const now = Date.now();
  const p = lastModelPair;
  const ci = p ? p._ci || (p._ci = extractCallInfo(p)) : null;
  if (p && pulsePair !== p) {
    pulsePair = p;
    pulseAction = '';
    try { pulseAction = turnToolLabel({ role: 'assistant', blocks: responseBlocks(p) }) || ''; } catch (_) {}
  }
  const call = st.start ? liveCalls[st.start.id] : null;
  let cls = 'p-idle', label = 'Idle', rate = '', ttft = '';
  const tip = [];
  if (st.kind === 'none') label = 'No model call yet';
  else if (st.kind === 'flight') {
    cls = 'p-flight';
    label = phaseOf(call);
    if (call) {
      const r = liveRate(call);
      if (r) rate = '\u2248' + fmtRate(r);
      if (call.ttftMs != null) ttft = fmtMs(call.ttftMs);
      if (call.tokens) tip.push('output: \u2248' + fmtCompact(call.tokens) + ' tokens');
      if (call.blind) tip.push('speed: thinking not on the wire');
      if (call.ttftMs != null && call.quietMs > QUIET_MS) label += ', quiet ' + pulseElapsed(call.quietMs);
    }
    if (openStarts.size > 1) tip.push('in flight: ' + openStarts.size + ' calls');
  } else {
    if (st.kind === 'tools') { cls = 'p-tools'; label = 'Running tools'; }
    const r = streamRate(p, ci), lat = extractLatency(p);
    if (r) rate = fmtRate(r);
    if (lat && lat.isToken) ttft = fmtMs(lat.ttftMs);
  }
  const since = st.since ? pulseElapsed(now - st.since) : '';
  // An active request owns its identity, including the first call and
  // model switches. Never label it with a previous response's model.
  const model = st.start ? st.start.model : ci ? ci.model : '';
  const eff = st.start ? st.start.effort : p ? extractEffort(p.request.body) : null;
  const slots = [{ cls: 'p-state ' + cls, tip: tip.length ? label + '\t' + since + '\n' + tip.join('\n') : '',
    html: '<span class="p-dot" aria-hidden="true"></span><span class="p-label">' + escapeHtml(label) + '</span>' +
      (openStarts.size > 1 ? '<span class="p-more">+' + (openStarts.size - 1) + '</span>' : '') +
      (since ? '<span class="p-t">' + escapeHtml(since) + '</span>' : '') }];
  // The prompt cache, draining. Only the newest call's deadline means
  // anything: every later hit refreshes it.
  const cc = p ? summarizeCache(ci, p.request.body, pairEndMs(p)) : null;
  if (cc && cc.expiresAt) {
    const left = cc.expiresAt - now;
    const pct = Math.max(0, Math.min(100, (left / Math.max(1, cc.expiresAt - pairEndMs(p))) * 100));
    slots.push({ cls: 'p-cache ' + (left <= 0 ? 'p-exp' : left < 300000 ? 'p-warn' : 'p-ok'), tip: cc.title,
      html: '<span class="p-k">cache</span><span class="p-bar"><span class="p-fill" style="width:' + pct.toFixed(1) + '%"></span></span>' +
        '<span class="p-v p-left">' + (left <= 0 ? 'expired' : pulseClock(left)) + '</span>' });
  }
  if (rate || ttft || st.kind === 'flight') {
    slots.push({ cls: 'p-rate', html: slotVal(rate || '\u2014'), tip: tipOf('Speed', rate, [['of', st.kind === 'flight' ? 'this reply so far' : 'the last reply'], ['clock', 'from first token']]) });
    slots.push({ cls: 'p-ttft', html: slotVal(ttft || '\u2014', 'first token') });
  }
  if (model) slots.push({ cls: 'p-model', html: '<span class="p-v">' + escapeHtml(shortModel(model)) + '</span>' + (eff ? effortHtml(eff.v) : '') });
  const acct = accountSlot();
  if (acct) slots.push(acct);
  if (st.kind === 'tools' && pulseAction) slots.push({ cls: 'p-act', html: pulseAction });
  paintSlots(slots);
}

// ---- Whose quota this run spends ----
// Every reply says which account it was charged to, and the provider told the
// client who that is (src/account.ts). The limits are off the newest reply that
// carried them.
function runAccount() {
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i]._cat !== 'messages') continue;
    const key = accountOf(pairs[i], CLIENT_WIRE);
    if (key) return accountCard(META.accounts, key);
  }
  return null;
}
function accountRows(a) { return (a.email ? '\n' + a.email : '') + (a.plan ? '\nplan: ' + a.plan : ''); }
let quotaPair = { of: null, q: null };
function runQuota() {
  if (lastModelPair && quotaPair.of !== lastModelPair) {
    const q = quotaOf(lastModelPair);
    quotaPair = { of: lastModelPair, q: q || quotaPair.q };
  }
  return quotaPair.q;
}
function fmtReset(ms) {
  const d = new Date(ms), day = new Date().toDateString() === d.toDateString();
  return (day ? '' : (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0') + ' ') + fmtTime(d).slice(0, 5);
}
function accountSlot() {
  const a = runAccount();
  if (!a) return null;
  const q = (runQuota() || []).map(l => Object.assign({}, l, { pct: l.resetsAt && l.resetsAt < Date.now() ? 0 : l.pct }));
  const tip = a.name + accountRows(a) + q.map(l => '\n' + l.k + ' limit: ' + l.pct + '%' + (l.resetsAt ? '\tresets ' + fmtReset(l.resetsAt) : '')).join('');
  return { cls: 'p-acct', mask: 'usage', tip,
    html: slotVal(escapeHtml(a.name)) + q.map(l => '<span class="p-lim' + (l.pct >= 90 ? ' p-full' : '') + '">' + l.k + ' ' + l.pct + '%</span>').join('') };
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
  bootSay('Opening ' + window.__PAIRS__.length.toLocaleString() + ' requests');
  for (const p of window.__PAIRS__) ingestPair(p);
  dataIn = true;
  bootDone();
  statusEl.textContent = 'snapshot';
  statusEl.className = 'status snapshot';
  autoScroll = false;
  autoScrollBtn.classList.remove('active');
} else {
  if (IS_VIEW) {
    // Reading a finished trace: no auto-tail, the document opens where
    // documents open. The socket still loads the pairs.
    statusEl.textContent = 'saved';
    statusEl.className = 'status snapshot';
    autoScroll = false;
    autoScrollBtn.classList.remove('active');
  }
  connect();
}
render();
route();
