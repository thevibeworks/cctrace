// Counted under the other filters: a chip's number is the number of rows a
// press on it shows (docs/design/filtering.md).
function catCounts() {
  const counts = { all: 0, background: 0, backgroundFailed: 0 };
  for (const c of CATS) counts[c.id] = 0;
  for (const p of pairs) {
    if ((p.prior && !showPrior) || !matchesText(p)) continue;
    counts[p._cat] = (counts[p._cat] || 0) + 1;
    if (!BACKGROUND[p._cat]) { counts.all++; continue; }
    counts.background++;
    if (!p.response || p.response.status >= 400) counts.backgroundFailed++;
  }
  if (showBackground || filter) counts.all += counts.background;
  return counts;
}

// The category filter: text toggles with counts, in the same band as the
// text filter. Only categories this trace has, and only the ones currently
// listed; the background control beside them owns the rest.
function renderCats() {
  const counts = catCounts();
  const chip = (id, label, color, n) =>
    '<button class="chip cat' + (activeCat === id ? ' active' : '') + (n ? '' : ' none') + (id === 'all' ? ' strip-all' : '') + '" aria-pressed="' + (activeCat === id) + '" data-cat="' + id + '">' +
    (color ? '<i class="cat-dot" style="--cat:' + color + '"></i>' : '') + label + ' <span class="n">' + n + '</span></button>';
  let html = chip('all', 'All', '', counts.all);
  for (const c of CATS) {
    if (BACKGROUND[c.id] && !showBackground && !filter && activeCat !== c.id) continue;
    const n = counts[c.id] || 0;
    if (pairs.some(p => p._cat === c.id) || activeCat === c.id) html += chip(c.id, catName(c), c.color, n);
  }
  const left = catsEl.scrollLeft;
  catsEl.innerHTML = html;
  settleStrip(catsEl, left);
  catsEl.querySelectorAll('.cat').forEach(el => {
    // Pressed again it lets go, like every chip.
    el.onclick = () => { activeCat = activeCat === el.dataset.cat ? 'all' : el.dataset.cat; filtersChanged(); };
  });
  // What is hidden is counted, where it would have been, with the control
  // that shows it. A failure in there is said out loud.
  bgToggle.hidden = !counts.background;
  bgToggle.setAttribute('aria-pressed', String(showBackground));
  bgToggle.innerHTML = counts.background + '<span class="bg-word"> background</span> ' + (showBackground ? 'shown' : 'hidden') +
    (counts.backgroundFailed ? ' <span class="err">(' + counts.backgroundFailed + ' failed)</span>' : '') +
    ' <span class="bg-act">' + (showBackground ? 'hide' : 'show') + '</span>';
  bgToggle.title = tipOf('Background', String(counts.background), CATS.filter(c => BACKGROUND[c.id] && counts[c.id]).sort((a, b) => counts[b.id] - counts[a.id]).slice(0, 6).map(c => [catName(c).toLowerCase(), String(counts[c.id])]));
}

// ---- Boot + notice (item 5) ----
// The loading shell stays up until the pairs are actually in: on a live
// or view page that is the init frame, on a snapshot it is the embedded
// payload. A socket that never answers must not leave a skeleton
// forever, so a lost connection and a 15s floor both take it down.
function bootDone() { if (document.body.classList) document.body.classList.add('booted'); }
function bootSay(s) {
  const el = document.getElementById('boot-n');
  if (el) el.textContent = s;
}
let noticeTimer = 0;
function notice(s) {
  const el = document.getElementById('notice');
  if (!el) return;
  el.textContent = s;
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { el.hidden = true; }, 8000);
}
setTimeout(bootDone, 15000);

function connect() {
  // Origin-relative, never a baked port: behind container/host port
  // forwards the server's bound port is not the port the browser sees,
  // and a baked URL can hand this page another instance's stream.
  const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => {
    if (IS_VIEW) { statusEl.textContent = 'saved'; statusEl.className = 'status snapshot'; }
    else if (IS_TAIL) { statusEl.textContent = 'tail'; statusEl.className = 'status connected'; }
    else { statusEl.textContent = 'live'; statusEl.className = 'status connected'; }
  };
  ws.onclose = () => {
    // A view page losing its server is not an outage — the document is
    // already here. Only a live capture reports "offline".
    if (IS_VIEW) { statusEl.textContent = 'saved'; statusEl.className = 'status snapshot'; }
    else { statusEl.textContent = 'offline'; statusEl.className = 'status disconnected'; }
    bootDone(); // a shell with no socket behind it is a lie
    setTimeout(connect, 1000);
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'loading') {
      // Sent right before init: how much is on its way, so the wait is
      // a number instead of a blank page.
      const n = msg.pairs || 0;
      bootSay('Receiving ' + n.toLocaleString() + ' request' + (n === 1 ? '' : 's') +
        (msg.bytes ? ', ' + fmtBytes(msg.bytes) : ''));
      return;
    }
    if (msg.type === 'init') {
      if (msg.traceBytes) traceBytes = msg.traceBytes;
      pairs.length = 0;
      sessionRevision++;
      pairIdx = { n: -1, map: null };
      detailOriginal = null;
      replayOriginal = null;
      ctxLoaded = null; // its pair object is gone with the list
      if (replayLoad) replayLoad.controller.abort();
      replayLoad = null;
      lastModelPair = null;
      for (const p of msg.pairs) ingestPair(p);
      // Requests in flight when this page connected: the server hands
      // them over so a page that arrives MID-request knows the model is
      // working, instead of waiting for a start event it already missed.
      dataIn = true;
      openStarts.clear();
      liveCalls = msg.progress || {};
      for (const s of msg.starts || []) if (s && s.id) openStarts.set(s.id, s);
      for (const p of pairs) {
        openStarts.delete(p.id);
        const s = extractSessionId(p, CLIENT_WIRE);
        if (s) liveSids.add(s);
      }
      // Shown before it is routed: a pane that is not laid out yet cannot be
      // scrolled to its newest turn.
      bootDone();
      render();
      route();
      renderPulse();
    } else if (msg.type === 'fold') {
      for (const item of msg.requests || []) {
        const p = pairOf(item.id);
        if (!p) continue;
        // Context memos computed from the REAL body outlive the fold:
        // exact beats derived, and the stub that replaces it carries
        // the same sums anyway. A memo that was already derived is
        // dropped — this frame may name a different keeper, and a
        // derived body holds a slice of a keeper that just folded.
        const wasStub = !!(p.request.body && p.request.body._cctrace_stub);
        p.request.body = item.body;
        if (wasStub) { delete p._ctxc; delete p._ctxBody; }
        if (item.callInfo) p._ci = item.callInfo;
        delete p._sc;
      }
      // The keeper this frame folded backs other steps' derivations;
      // drop those slices so they re-derive against what is left.
      for (const p of pairs) delete p._ctxBody;
      sessionRevision++;
      sessionCache = { key: '', threads: [] };
      fullCache = { key: '', threads: [] };
      laneCache = { key: '', lanes: null };
      ctxTlCache.clear();
      ctxStatCache.clear();
      ctxGraphCache.clear();
      if (detailId && !detailOriginal) openDetail(detailId);
    } else if (msg.type === 'start') {
      // A model call was forwarded and has no response yet. The strip
      // draws it as an open span; the live status shows its own model
      // and effort while the request is working.
      if (msg.start && msg.start.id && !openStarts.has(msg.start.id)) {
        openStarts.set(msg.start.id, msg.start);
        rpLiveRefresh();
        renderPulse(); // the status bar's "in flight" is exactly this
      }
    } else if (msg.type === 'progress') {
      liveCalls = msg.calls || {};
      renderPulse();
    } else if (msg.type === 'accounts') {
      META.accounts = msg.accounts;
      renderCtx();
      renderPulse();
    } else if (msg.type === 'pricing') {
      // Newer prices: every figure on the page is worked out again.
      window.__PRICING__ = META.pricing = msg.pricing;
      META.pricingAges = msg.pricingAges;
      for (const p of pairs) delete p._sc;
      sessionRevision++;
      render();
      if (view === 'session') showSession(sessionSelKey);
      if (view === 'context') showContext(sessionSelKey);
    } else if (msg.type === 'start-end') {
      // The server gave up on an in-flight request (no pair after its
      // TTL) — the one retirement a page cannot see for itself.
      if (msg.id && openStarts.delete(msg.id)) { rpLiveRefresh(); renderPulse(); }
    } else if (msg.type === 'pair') {
      if (msg.traceBytes) traceBytes = msg.traceBytes;
      // TAIL, measured BEFORE the pair lands: was the cursor at the live
      // edge, and was the reader at the bottom of the conversation?
      // Terminal semantics — stick when you're there, never yank when
      // you're not (docs/design/ui.md 3).
      const preSpan = replay.active ? replaySpan(pairs) : null;
      const wasAtEdge = !!preSpan && replay.cursor >= preSpan.t1 - 0.5;
      const wasAtBottom = wasAtEdge && convoAtBottom();
      // The response retires its start even when the page rejects the
      // pair — the server retires silently on land, nothing else would.
      if (msg.pair && msg.pair.id) { openStarts.delete(msg.pair.id); delete liveCalls[msg.pair.id]; }
      if (!ingestPair(msg.pair)) return;
      renderStats();
      renderCats();
      renderCtx();
      renderPulse();
      if (view !== 'requests') requestsDirty = true;
      // An untouched page that opened before the first answer lands on the
      // conversation once there is one: '' means "the session, if any".
      if (view === 'requests' && !location.hash && !detailId && !filter && msg.pair._cat === 'messages') route();
      else if (view === 'requests' && passesFilters(msg.pair)) appendLive(msg.pair);
      refreshDetailNav();
      // A NEW session id mid-run (e.g. /clear): follow it only while
      // tailing — reading history is never yanked (terminal semantics).
      const nsid = extractSessionId(msg.pair, CLIENT_WIRE);
      if (nsid && !liveSids.has(nsid)) {
        const firstSid = liveSids.size === 0;
        liveSids.add(nsid);
        if (!firstSid && view === 'session' && convoAtBottom()) sessionSelKey = null;
      }
      // While tailing, the tail branch below owns the session render:
      // it moves the cursor first, so rendering here would build the
      // whole view twice per landed pair, once at a cursor already gone.
      if (view === 'session' && !wasAtEdge) showSession(sessionSelKey);
      if (view === 'context') showContext(sessionSelKey);
      rpLiveRefresh(); // the strip grows at the right edge
      if (wasAtEdge) {
        // The cursor FOLLOWS: the stage and the conversation move to the
        // new edge together.
        const postSpan = replaySpan(pairs);
        if (postSpan) {
          replay.cursor = postSpan.t1;
          refreshReplay({ follow: false });
          if (wasAtBottom) convoToBottom();
          updateReplayHash();
        }
      }
    } else if (msg.type === 'history') {
      // Prior-run pairs of a continued session: merge, resort, re-render.
      // The conversation just grew UPWARD — say so quietly, or a reader
      // scrolled into the middle sees the ground move for no reason.
      const before = pairs.length;
      const known = new Set(pairs.map(p => p.id));
      for (const p of msg.pairs) {
        if (!known.has(p.id)) ingestPair(p);
        openStarts.delete(p.id);
        const s = extractSessionId(p, CLIENT_WIRE);
        if (s) liveSids.add(s);
      }
      pairs.sort((a, b) => (a.request.timestamp || 0) - (b.request.timestamp || 0));
      const grew = pairs.length - before;
      if (grew > 0) notice('Added ' + grew.toLocaleString() + ' earlier request' + (grew === 1 ? '' : 's') + ' from previous runs of this session');
      bootDone();
      render();
      refreshDetailNav();
      // Merged history moves the tape's LEFT edge, not the cursor — but
      // the axis it hangs on is new, so the playhead, the veil and the
      // tape length have to be re-read on it or they point at the old one.
      if (replay.active) renderReplayBar();
      if (view === 'session') showSession(sessionSelKey);
      if (view === 'context') showContext(sessionSelKey);
    } else if (msg.type === 'purged') {
      // Pairs deleted via select-to-purge (this page or another one on
      // the same server): drop them everywhere and re-render.
      const gone = new Set(msg.ids || []);
      sessionRevision++;
      pairIdx = { n: -1, map: null };
      if (detailOriginal && gone.has(detailOriginal.id)) detailOriginal = null;
      if (replayOriginal && gone.has(replayOriginal.id)) replayOriginal = null;
      if (ctxLoaded && gone.has(ctxLoaded.id)) ctxLoaded = null;
      if (replayLoad && gone.has(replayLoad.id)) { replayLoad.controller.abort(); replayLoad = null; }
      for (let i = pairs.length - 1; i >= 0; i--) if (gone.has(pairs[i].id)) pairs.splice(i, 1);
      for (const id of gone) selIds.delete(id);
      sessionCache = { key: '', threads: [] };
      // The replay caches key on pairs.length: a purge of k followed by
      // k arrivals would otherwise serve the purged picture again.
      fullCache = { key: '', threads: [] };
      laneCache = { key: '', lanes: null };
      rpStripKey = '';
      if (stepId && gone.has(stepId)) stepId = null;
      if (detailId && gone.has(detailId)) closeEvidence();
      render();
      updateSelBar();
      refreshDetailNav();
      if (view === 'session') showSession(sessionSelKey);
      if (view === 'context') showContext(sessionSelKey);
    }
  };
}
