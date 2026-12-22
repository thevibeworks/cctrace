// ---- Routing: '' -> list, #/p/<id> -> detail panel, #/session[/<key>] ----

function route() {
  const h = location.hash;
  let m;
  if ((m = h.match(/^#\/p\/(.+)$/))) {
    let id = m[1];
    try { id = decodeURIComponent(id); } catch {}
    setView('requests');
    openDetail(id);
  } else if ((m = h.match(/^#\/session(?:\/([^/@][^/]*))?(?:\/([^/@][^/]*))?(?:\/@(.+))?$/))) {
    // #/session[/<sid8-or-thread-key>[/<thread-key>]][/@<pair>] — the
    // first segment resolves as a thread key first (back-compat), then
    // as a session-id prefix (the sessions layer).
    let key = m[1] || null;
    if (key) { try { key = decodeURIComponent(key); } catch {} }
    let sub = m[2] || null;
    if (sub) { try { sub = decodeURIComponent(sub); } catch {} }
    let anchor = m[3] || null;
    if (anchor) { try { anchor = decodeURIComponent(anchor); } catch {} }
    setView('session');
    if (anchor) {
      // Deep link to a moment (@pair) or a slice (@a..b): enter replay
      // paused — at that pair's end, or at the window's end with the
      // slice set (pair ids survive cross-run merges; clocks wouldn't).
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
  } else if ((m = h.match(/^#\/context(?:\/([^/@=][^/]*))?(?:\/([^/@=][^/]*))?(?:\/=(\w+))?$/))) {
    // #/context[/<sid8-or-thread-key>[/<thread-key>]][/=<deck>] — same
    // key grammar as the sessions view; the selection is SHARED with
    // it, so tab switches keep the conversation in focus. The deck
    // (window|stream|events) rides an '='-marked tail segment so it
    // can never be mistaken for a thread key.
    let key = m[1] || null;
    if (key) { try { key = decodeURIComponent(key); } catch {} }
    let sub = m[2] || null;
    if (sub) { try { sub = decodeURIComponent(sub); } catch {} }
    if (m[3]) setCtxMode(m[3]);
    setView('context');
    showContext(key, sub);
  } else if ((m = h.match(/^#\/trajectory(?:\/([^/@][^/]*))?(?:\/([^/@][^/]*))?$/))) {
    // The Trajectory tab folded into the context page (0.45): the
    // record stream is one of its three decks, not a second view of
    // the same thread. Old links keep working — they land on the
    // stream and rewrite themselves to the context route.
    let key = m[1] || null;
    if (key) { try { key = decodeURIComponent(key); } catch {} }
    let sub = m[2] || null;
    if (sub) { try { sub = decodeURIComponent(sub); } catch {} }
    setCtxMode('stream');
    setView('context');
    showContext(key, sub);
    history.replaceState(null, '', ctxHash(sessionSelKey, 'stream'));
  } else {
    setView('requests');
    closeDetail();
  }
}
window.addEventListener('hashchange', route);

function setView(v) {
  // Entering the sessions view must POSITION both panes — the outline
  // scrolled to its active row, the conversation at its landing point —
  // instantly: arrival is not a jump, the destination is simply there
  // (ui.md motion budget; animation is reserved for in-view jumps).
  if (v === 'session' && view !== 'session') pendingSessionFocus = true;
  view = v;
  if (v === 'requests' && requestsDirty) render();
  if (v !== 'requests' && selMode) setSelMode(false);
  // Presentation belongs to the sessions view: leaving it must not
  // strand a reader on a page with no header and no toolbar.
  if (v !== 'session') { document.body.classList.remove('present'); setSessionFocus(false); }
  document.body.classList.toggle('view-session', v === 'session');
  document.body.classList.toggle('view-context', v === 'context');
  tabRequests.classList.toggle('active', v === 'requests');
  tabSession.classList.toggle('active', v === 'session');
  tabContext.classList.toggle('active', v === 'context');
  // The rail says where you are; the header says what this destination
  // is. aria-current carries it for a screen reader.
  for (const [el, name] of [[tabRequests, 'requests'], [tabSession, 'session'], [tabContext, 'context']]) {
    if (v === name) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  }
  const h1 = document.getElementById('page-title');
  if (h1) h1.textContent = v === 'session' ? 'Sessions' : v === 'context' ? 'Context' : 'Requests';
}
tabRequests.onclick = () => { location.hash = ''; };
tabSession.onclick = () => { location.hash = threadHash(sessionSelKey); };
// The context tab keeps the sessions view's selection — same thread,
// different lens.
tabContext.onclick = () => { location.hash = ctxHash(sessionSelKey, ctxMode); };
function ctxHash(key, mode) {
  return '#/context' + (key ? '/' + encodeURIComponent(shortKeyStr(key)) : '') +
    (mode && mode !== 'window' ? '/=' + mode : '');
}

function openDetail(id) {
  const isNew = detailId !== id;
  if (isNew) detailOriginal = null;
  detailId = id;
  document.body.classList.add('detail-open');
  try { detailEl.innerHTML = renderDetail(id); }
  catch (e) { detailEl.innerHTML = detailNavHtml(id) + brokenItem('request', id, e); }
  detailEl.querySelectorAll('details[data-raw][open]').forEach(fillRaw);
  if (isNew) detailEl.scrollTop = 0;
  markSelected();
}

function closeDetail() {
  if (detailId === null) { markSelected(); return; }
  detailId = null;
  detailOriginal = null;
  document.body.classList.remove('detail-open');
  detailEl.innerHTML = '';
  markSelected();
}

function markSelected() {
  pairsEl.querySelectorAll('.pair.selected').forEach(el => el.classList.remove('selected'));
  if (!detailId) return;
  const esc = window.CSS && CSS.escape ? CSS.escape(detailId) : detailId;
  const el = pairsEl.querySelector('.pair[data-id="' + esc + '"]');
  if (el) { el.classList.add('selected'); el.scrollIntoView({ block: 'nearest' }); }
}

// prev/next walk the FILTERED list, not the full capture.
function navDetail(step) {
  const vis = visibleList();
  if (!vis.length) return;
  const i = vis.findIndex(p => p.id === detailId);
  const next = i === -1 ? vis[0] : vis[i + step];
  if (next) location.hash = '#/p/' + encodeURIComponent(next.id);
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

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (actMenu.classList.contains('open')) { closeActions(); actionsToggle.focus(); e.preventDefault(); return; }
    if (document.body.classList.contains('threads-mobile-open')) { closeThreadDrawer(); threadsToggle.focus(); e.preventDefault(); return; }
    if (document.body.classList.contains('session-focus')) { setSessionFocus(false); focusToggle.focus(); e.preventDefault(); return; }
    if (contextEl.classList.contains('cx-summary-mobile-open')) { contextEl.classList.remove('cx-summary-mobile-open'); paintCtxSummary(); e.preventDefault(); return; }
  }
  if (e.target && e.target.tagName === 'SELECT') return;
  if (e.target && /^(BUTTON|A|SUMMARY)$/.test(e.target.tagName) && (e.key === ' ' || e.key === 'Enter')) return;
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  if (e.key === '/') { (view === 'session' && sfindEl ? sfindEl : filterEl).focus(); e.preventDefault(); return; }
  // A FOCUSED tool row is its own list (item 12): j/k or the arrows walk
  // the tool rows of the pane you are in; Enter toggles the one you land
  // on (the browser's own summary behavior, let through above). Nothing
  // focused means the pane keys below still mean what they always did.
  if (/^(j|k|ArrowDown|ArrowUp)$/.test(e.key) && e.target && e.target.matches &&
      e.target.matches('summary[data-peek]')) {
    e.preventDefault();
    const pane = (e.target.closest && e.target.closest('#convo, #detail, #threads')) || document;
    const rows = Array.prototype.slice.call(pane.querySelectorAll('summary[data-peek]'));
    const next = rows[rows.indexOf(e.target) + (e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)];
    if (next && next.focus) {
      next.focus();
      if (next.scrollIntoView) next.scrollIntoView({ block: 'nearest' });
    }
    return;
  }
  if (view === 'context') {
    const ctxThread = () => getThreads().find(x => x.key === sessionSelKey);
    if (e.key === 'Escape') {
      // Escape peels one layer at a time: the inspector, the brushed
      // range, then the zoom, then the view. Dropping straight out of
      // a page you have scoped is the thing that makes a reader stop
      // scoping.
      const t = ctxThread();
      if (ctxInspOpen && ctxPick() && t) { ctxInspOpen = false; ctxRepaintInsp(); return; }
      if (ctxRange && t) { ctxRange = null; renderContextView(t); return; }
      if (ctxZoom > 1 && t) { ctxZoom = 1; renderContextView(t); return; }
      location.hash = '';
      return;
    }
    if (e.key === '1' || e.key === '2' || e.key === '3') {
      const t = ctxThread();
      if (!t) return;
      setCtxMode(CTX_MODES[+e.key - 1]);
      history.replaceState(null, '', ctxHash(t.key, ctxMode));
      renderContextView(t, { deckOnly: true });
      return;
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // Walk the pinned step through the overview — the keyboard face
      // of click-to-pin.
      e.preventDefault();
      const t = ctxThread();
      if (!t) return;
      const steps = ctxData(t).tl.steps;
      if (!steps.length) return;
      let i = steps.findIndex(s => s.pairId === ctxPinned);
      if (i === -1) i = steps.length - 1;
      i = Math.max(0, Math.min(steps.length - 1, i + (e.key === 'ArrowRight' ? 1 : -1)));
      ctxPinned = steps[i].pairId;
      renderContextView(t);
      const el = contextEl.querySelector('[data-cxbar="' + (window.CSS && CSS.escape ? CSS.escape(ctxPinned) : ctxPinned) + '"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    return;
  }
  if (view === 'requests' && selMode && !detailId && e.key === 'Escape') { setSelMode(false); return; }
  if (view === 'requests' && detailId) {
    if (e.key === 'Escape') location.hash = '';
    else if (e.key === 'j' || e.key === 'ArrowDown') { navDetail(1); e.preventDefault(); }
    else if (e.key === 'k' || e.key === 'ArrowUp') { navDetail(-1); e.preventDefault(); }
  } else if (view === 'session') {
    if (e.key === 'g') { railJump(convoEl, 'top'); return; }
    if (e.key === 'G') { railJump(convoEl, 'bottom'); return; }
    if (e.key === 's') { railJump(convoEl, 'sys'); return; }
    if (e.key === 'k') { railJump(convoEl, 'tprev'); return; }
    if (e.key === 'j') { railJump(convoEl, 'tnext'); return; }
    if (e.key === 'p') { railJump(convoEl, 'uprev'); return; }
    if (e.key === 'u') { railJump(convoEl, 'unext'); return; }
    // Presentation: the chrome steps out and the panes take the
    // viewport. Not persisted — a presentation is a moment.
    if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      document.body.classList.toggle('present');
      return;
    }
    // While replaying, [ / ] are CHAPTERS — the working-loop heads of
    // the thread on screen. They only switch SESSIONS when replay is
    // off: with a cursor on the tape, moving between loops is what the
    // reader means, and the session switcher is one Esc away.
    if ((e.key === '[' || e.key === ']') && replay.active) {
      e.preventDefault();
      seekChapter(e.key === ']' ? 1 : -1);
      return;
    }
    if (e.key === '[' || e.key === ']') {
      // Previous/next session, newest-first (same order as the pane).
      const threads = getThreads();
      const at = {};
      for (const t of threads) {
        if (!t.sessionId) continue;
        at[t.sessionId] = Math.max(at[t.sessionId] || 0, t.lastAt || t.firstAt || 0);
      }
      const sids = Object.keys(at).sort((a, b) => at[b] - at[a]);
      if (sids.length > 1) {
        let cur = null;
        for (const t of threads) if (t.key === sessionSelKey) cur = t.sessionId;
        let i = sids.indexOf(cur);
        i = e.key === ']' ? Math.min(sids.length - 1, i + 1) : Math.max(0, i - 1);
        location.hash = '#/session/' + encodeURIComponent(sids[i].slice(0, 8));
      }
      return;
    }
    if (e.key === 'Escape') {
      // Peel one layer at a time: presentation, then replay, then the
      // view. Dropping straight out of a mode you entered on purpose is
      // the thing that makes a reader stop entering modes.
      if (document.body.classList.contains('present')) { document.body.classList.remove('present'); return; }
      if (replay.active) exitReplay();
      else location.hash = '';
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
});
