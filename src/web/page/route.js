// ---- Routing ----
//   ''                         the session if there is one to read, else the list
//   #/session[/<sid8|key>[/<key>]][/~3.4 | /@<pair>[..<pair>]]
//   #/context[/<sid8|key>[/<key>]][/=<deck>]
//   #/requests, #/p/<pair>     the list; the list with one request open
//   #/trajectory/...           an old link, rewritten to the context stream

function dec(v) { if (!v) return null; try { return decodeURIComponent(v); } catch { return v; } }
function route() {
  const h = location.hash;
  let m;
  if ((m = h.match(/^#\/p\/(.+)$/))) {
    setView('requests');
    openDetail(dec(m[1]));
  } else if ((m = h.match(/^#\/session(?:\/([^/@~][^/]*))?(?:\/([^/@~][^/]*))?(?:\/@(.+)|\/~(\d+)(?:\.(\d+))?)?$/))) {
    // The first segment resolves as a thread key first (back-compat), then
    // as a session-id prefix.
    const key = dec(m[1]), sub = dec(m[2]), anchor = dec(m[3]);
    setView('session');
    if (anchor) {
      // A moment (@pair) or a slice (@a..b): enter replay paused, at that
      // pair's end or at the window's end with the slice set. Pair ids
      // survive cross-run merges; clocks wouldn't.
      const dots = anchor.indexOf('..');
      const pa = pairs.find(x => x.id === (dots === -1 ? anchor : anchor.slice(0, dots)));
      const pb = dots === -1 ? pa : pairs.find(x => x.id === anchor.slice(dots + 2));
      if (pa && pb) {
        if (dots !== -1) {
          replay.sliceA = pairEndMs(pa);
          replay.sliceB = pairEndMs(pb);
        }
        replay.cursor = Math.max(pairEndMs(pa), pairEndMs(pb));
        if (!replay.active) {
          replay.active = true;
          document.body.classList.add('replaying');
          tailPill.classList.remove('show');
          renderReplayStrip(true);
        }
        renderReplayBar();
      }
    }
    showSession(key, sub);
    // An address (~3 or ~3.4): land on that ask or step, and select it.
    if (m[4]) goAddress(+m[4] - 1, m[5] ? +m[5] : 0);
  } else if ((m = h.match(/^#\/context(?:\/([^/@=][^/]*))?(?:\/([^/@=][^/]*))?(?:\/=(\w+))?$/))) {
    // Same key grammar; the selection is shared with the session view. The
    // deck rides an '='-marked tail so it can never be read as a key.
    if (m[3]) setCtxMode(m[3]);
    setView('context');
    showContext(dec(m[1]), dec(m[2]));
  } else if ((m = h.match(/^#\/trajectory(?:\/([^/@][^/]*))?(?:\/([^/@][^/]*))?$/))) {
    setCtxMode('stream');
    setView('context');
    showContext(dec(m[1]), dec(m[2]));
    history.replaceState(null, '', ctxHash(sessionSelKey, 'stream'));
  } else if (h.indexOf('#/requests') === 0 || (pairs.length && !hasConversation())) {
    setView('requests');
    closeDetail();
  } else {
    setView('session');
    showSession(sessionSelKey);
  }
}
window.addEventListener('hashchange', route);

function setView(v) {
  // Entering the session POSITIONS both panes, instantly: arrival is not a
  // jump, the destination is simply there.
  if (v === 'session' && view !== 'session') pendingSessionFocus = true;
  const changed = view !== v;
  view = v;
  if (v === 'requests' && requestsDirty) render();
  if (v !== 'requests' && selMode) setSelMode(false);
  // Evidence belongs to the view it was opened in.
  if (changed && v !== 'requests') closeDetail();
  if (v !== 'session') setFocus(false);
  for (const name of ['session', 'context', 'requests']) document.body.classList.toggle('view-' + name, v === name);
  for (const [el, name] of [[tabRequests, 'requests'], [tabSession, 'session'], [tabContext, 'context']]) {
    el.classList.toggle('active', v === name);
    if (v === name) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
  $id('page-title').textContent = v === 'session' ? 'Session' : v === 'context' ? 'Context' : 'Requests';
}
// Every tab opens on the current selection: same thread, same step.
tabRequests.onclick = () => { location.hash = '#/requests'; };
tabSession.onclick = () => { location.hash = threadHash(sessionSelKey); };
tabContext.onclick = () => { location.hash = ctxHash(sessionSelKey, ctxMode); };
function ctxHash(key, mode) {
  return '#/context' + (key ? '/' + encodeURIComponent(shortKeyStr(key)) : '') +
    (mode && mode !== 'window' ? '/=' + mode : '');
}

// ---- The selection ----
// One step, whichever view picked it. A request outside every thread (a
// telemetry post) can be open as evidence but never becomes the selection.
function selectStep(id) {
  const t = id ? threadOfPair(id) : null;
  if (id && !t) return;
  stepId = id || null;
  if (t) sessionSelKey = t.key;
  paintSelection();
}
function paintSelection() {
  if (convoEl.querySelectorAll) {
    for (const el of convoEl.querySelectorAll('.turn.picked')) el.classList.remove('picked');
    if (stepId) for (const el of convoEl.querySelectorAll('.turn[data-pair]')) if (el.dataset.pair === stepId) el.classList.add('picked');
  }
  if (threadsEl.querySelectorAll) {
    for (const el of threadsEl.querySelectorAll('.orow.picked')) el.classList.remove('picked');
    if (stepId) for (const el of threadsEl.querySelectorAll('.orow[data-pair]')) if (el.dataset.pair === stepId) el.classList.add('picked');
  }
}
function goAddress(ord, step) {
  const t = getThreads().find(x => x.key === sessionSelKey);
  if (!t) return;
  const a = threadAddr(t);
  const L = a.loops[ord];
  if (!L) return;
  let vi = L.first;
  if (step) for (const v of L.members) if (a.at[v] && a.at[v].step === step) vi = v;
  const turn = a.vis[vi];
  if (step && turn && turn.pairId) selectStep(turn.pairId);
  convoToTurn(vi, true);
}

// ---- Evidence: the request itself, beside whatever you were reading ----
// In the list the open request IS the route (#/p/<id>); beside the
// conversation it opens in place, so the reading position never moves.
function openEvidence(id) {
  if (view === 'requests') { location.hash = '#/p/' + encodeURIComponent(id); return; }
  if (detailId === id) { closeEvidence(); return; }
  openDetail(id);
}
function closeEvidence() {
  if (view === 'requests') location.hash = '#/requests';
  else closeDetail();
}
window.closeEvidence = closeEvidence;
function openDetail(id) {
  const isNew = detailId !== id;
  if (isNew) detailOriginal = null;
  detailId = id;
  if (isNew) selectStep(id);
  document.body.classList.add('detail-open');
  try { detailEl.innerHTML = renderDetail(id); }
  catch (e) { detailEl.innerHTML = detailNavHtml(id) + brokenItem('request', id, e); }
  detailEl.querySelectorAll('details[data-raw][open]').forEach(fillRaw);
  if (isNew) detailEl.scrollTop = 0;
  markSelected();
}
function closeDetail() {
  if (detailId !== null) {
    detailId = null;
    detailOriginal = null;
    document.body.classList.remove('detail-open');
    detailEl.innerHTML = '';
  }
  markSelected();
}
function rowOf(id) {
  const esc = window.CSS && CSS.escape ? CSS.escape(id) : id;
  return pairsEl.querySelector('.pair[data-id="' + esc + '"]');
}
function markSelected() {
  pairsEl.querySelectorAll('.pair.selected').forEach(el => el.classList.remove('selected'));
  const id = detailId || stepId;
  if (!id || view !== 'requests') return;
  const el = rowOf(id);
  if (el) { el.classList.add('selected'); el.scrollIntoView({ block: 'nearest' }); }
}
// Previous and next walk what is listed: the filtered table, or beside the
// conversation, the steps of the thread being read.
function evidenceList() {
  if (view === 'requests') return visibleList().map(p => p.id);
  const t = getThreads().find(x => x.key === sessionSelKey);
  if (!t) return [];
  const a = threadAddr(t);
  return a.vis.map(x => x.pairId).filter(id => id && a.byPair[id]);
}
function navDetail(step) {
  const ids = evidenceList();
  if (!ids.length) return;
  const i = ids.indexOf(detailId || stepId);
  const next = i === -1 ? ids[0] : ids[i + step];
  if (!next) return;
  if (view === 'requests') { location.hash = '#/p/' + encodeURIComponent(next); return; }
  openDetail(next);
  const at = threadAddr(threadOfPair(next)).byPair[next];
  if (at) convoToTurn(at.vi);
}
window.navDetail = navDetail;

// ---- Find in session: fold-aware text search over the conversation ----
// Hits are top-level conversation nodes containing the query — folded
// tool bodies included, since folds are <details> already in the DOM.
// Jumping opens exactly the folds that hold the text, which is the one
// thing the browser's own Ctrl+F cannot do here.
const sfindEl = document.getElementById('sfind');
const sfindCount = document.getElementById('sfind-count');
let sfindIdx = -1;
function sfindHits() {
  const q = (sfindEl.value || '').trim().toLowerCase();
  const hits = [];
  if (q) {
    for (const node of convoEl.children) {
      if ((node.textContent || '').toLowerCase().includes(q)) hits.push(node);
    }
  }
  return { q, hits };
}
function sfindShow(n, total) {
  sfindCount.textContent = !sfindEl.value.trim() ? ''
    : !total ? 'no hits'
    : n ? n + '/' + total
    : total + ' hit' + (total === 1 ? '' : 's');
}
function sfindJump(step) {
  const { q, hits } = sfindHits();
  if (!hits.length) { sfindIdx = -1; sfindShow(0, 0); return; }
  sfindIdx = ((sfindIdx + step) % hits.length + hits.length) % hits.length;
  const node = hits[sfindIdx];
  for (const d of node.querySelectorAll('details')) {
    if (!d.open && (d.textContent || '').toLowerCase().includes(q)) d.open = true;
  }
  node.scrollIntoView({ block: 'center' });
  node.classList.remove('find-flash');
  void node.offsetWidth; // restart the flash animation
  node.classList.add('find-flash');
  sfindShow(sfindIdx + 1, hits.length);
}
if (sfindEl) {
  sfindEl.addEventListener('input', () => { sfindIdx = -1; sfindShow(0, sfindHits().hits.length); });
  sfindEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { sfindJump(e.shiftKey ? -1 : 1); e.preventDefault(); }
    else if (e.key === 'Escape') {
      if (sfindEl.value) { sfindEl.value = ''; sfindIdx = -1; sfindShow(0, 0); }
      else sfindEl.blur();
      e.stopPropagation();
    }
  });
}

// ---- Keyboard ----
// Esc closes the innermost open thing and nothing else: menu, card, drawer,
// evidence, then whatever mode the view is in. At rest it does nothing.
function escape() {
  const menu = openMenu();
  if (menu) { closeMenus(); menu[0].focus(); return true; }
  if (keysOpen) { toggleKeys(false); return true; }
  if (document.body.classList.contains('threads-mobile-open')) { closeThreadDrawer(); threadsToggle.focus(); return true; }
  if (contextEl.classList.contains('cx-summary-mobile-open')) { contextEl.classList.remove('cx-summary-mobile-open'); paintCtxSummary(); return true; }
  if (view === 'requests' && selMode && !detailId) { setSelMode(false); return true; }
  if (detailId) { closeEvidence(); return true; }
  if (view === 'context') {
    // One layer at a time: the inspector, the brushed range, the zoom, the pin.
    const t = getThreads().find(x => x.key === sessionSelKey);
    if (!t) return false;
    if (ctxInspOpen && ctxPick()) { ctxInspOpen = false; ctxRepaintInsp(); return true; }
    if (ctxRange) { ctxRange = null; renderContextView(t); return true; }
    if (ctxZoom > 1) { ctxZoom = 1; renderContextView(t); return true; }
    if (stepId) { stepId = null; renderContextView(t); return true; }
    return false;
  }
  if (view === 'session') {
    if (document.body.classList.contains('present')) { setFocus(false); return true; }
    if (replay.active) { exitReplay(); return true; }
  }
  if (stepId) { selectStep(null); markSelected(); return true; }
  return false;
}

function switchSession(dir) {
  const at = {};
  let cur = null;
  for (const t of getThreads()) {
    if (!t.sessionId) continue;
    at[t.sessionId] = Math.max(at[t.sessionId] || 0, t.lastAt || t.firstAt || 0);
    if (t.key === sessionSelKey) cur = t.sessionId;
  }
  const sids = Object.keys(at).sort((a, b) => at[b] - at[a]);
  if (sids.length < 2) return;
  const i = Math.max(0, Math.min(sids.length - 1, sids.indexOf(cur) + dir));
  location.hash = '#/session/' + encodeURIComponent(sids[i].slice(0, 8));
}

document.addEventListener('keydown', (e) => {
  const tag = (e.target && e.target.tagName) || '';
  if (e.key === 'Escape') {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) { e.target.blur(); return; }
    if (escape()) e.preventDefault();
    return;
  }
  if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^(BUTTON|A|SUMMARY)$/.test(tag) && (e.key === ' ' || e.key === 'Enter')) return;
  if (e.key === '?') { toggleKeys(); return; }
  if (e.key === '/') {
    const box = view === 'session' ? sfindEl : view === 'requests' ? filterEl : $id('tj-search');
    if (box) { box.focus(); e.preventDefault(); }
    return;
  }
  // A focused fold is its own list: j/k or the arrows walk the folds of the
  // pane you are in, and Enter toggles the one you land on.
  if (/^(j|k|ArrowDown|ArrowUp)$/.test(e.key) && e.target && e.target.matches && e.target.matches('summary[data-peek]')) {
    e.preventDefault();
    const pane = (e.target.closest && e.target.closest('#convo, #detail, #threads')) || document;
    const rows = Array.prototype.slice.call(pane.querySelectorAll('summary[data-peek]')).filter(r => r.offsetParent !== null);
    const next = rows[rows.indexOf(e.target) + (e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)];
    if (next && next.focus) {
      next.focus();
      if (next.scrollIntoView) next.scrollIntoView({ block: 'nearest' });
    }
    return;
  }
  if (view === 'context') keyContext(e);
  else if (view === 'requests') keyRequests(e);
  else keySession(e);
});

function keyContext(e) {
  const t = getThreads().find(x => x.key === sessionSelKey);
  if (!t) return;
  if (e.key === '1' || e.key === '2' || e.key === '3') {
    setCtxMode(CTX_MODES[+e.key - 1]);
    history.replaceState(null, '', ctxHash(t.key, ctxMode));
    renderContextView(t, { deckOnly: true });
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    // Walk the picked step along the chart: the keyboard face of a click.
    e.preventDefault();
    const steps = ctxData(t).tl.steps;
    if (!steps.length) return;
    let i = steps.findIndex(s => s.pairId === stepId);
    if (i === -1) i = steps.length - 1;
    i = Math.max(0, Math.min(steps.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)));
    stepId = steps[i].pairId;
    renderContextView(t);
    const el = contextEl.querySelector('[data-cxbar="' + (window.CSS && CSS.escape ? CSS.escape(stepId) : stepId) + '"]');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
}

function keyRequests(e) {
  const dir = e.key === 'j' || e.key === 'ArrowDown' ? 1 : e.key === 'k' || e.key === 'ArrowUp' ? -1 : 0;
  if (dir && detailId) { navDetail(dir); e.preventDefault(); return; }
  if (dir) {
    // No evidence open: the keys move the selection, Enter opens it.
    const rows = visibleList();
    const i = rows.findIndex(p => p.id === rowCursor());
    const next = rows[i === -1 ? (dir > 0 ? 0 : rows.length - 1) : i + dir];
    if (next) {
      pairsEl.querySelectorAll('.pair.selected').forEach(el => el.classList.remove('selected'));
      const el = rowOf(next.id);
      if (el) { el.classList.add('selected'); el.scrollIntoView({ block: 'nearest' }); }
      selectStep(next.id);
    }
    e.preventDefault();
  } else if (e.key === 'Enter' && rowCursor()) {
    location.hash = '#/p/' + encodeURIComponent(rowCursor());
  }
}
function rowCursor() {
  const el = pairsEl.querySelector('.pair.selected');
  return el ? el.dataset.id : null;
}

function keySession(e) {
  const jumps = { g: 'top', G: 'bottom', s: 'sys', k: 'tprev', j: 'tnext', K: 'uprev', J: 'unext', p: 'uprev', u: 'unext' };
  if (jumps[e.key]) { convoJump(jumps[e.key]); return; }
  if (e.key === 'f' || e.key === 'F') { setFocus(!document.body.classList.contains('present')); return; }
  if (e.key === '{' || e.key === '}') { switchSession(e.key === '}' ? 1 : -1); return; }
  if (e.key === '[' || e.key === ']') {
    e.preventDefault();
    // With a cursor on the tape the brackets step between asks; reading,
    // '[' is the outline.
    if (replay.active) seekChapter(e.key === ']' ? 1 : -1);
    else if (e.key === '[') toggleOutline();
    return;
  }
  if (e.key === 'Enter') {
    const el = readingStep();
    if (el) openEvidence(el.dataset.pair);
  } else if (e.key === ' ') {
    e.preventDefault();
    if (replay.playing) { pausePlayback(); updateReplayHash(); }
    else startPlayback();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    stepReplay(e.key === 'ArrowRight' ? 1 : -1, !e.shiftKey);
  } else if (e.key === 'Home' && replay.active) {
    e.preventDefault();
    seekReplay(rpHome());
    updateReplayHash();
  } else if (e.key === 'End' && replay.active) {
    e.preventDefault();
    seekEnd();
  }
}
