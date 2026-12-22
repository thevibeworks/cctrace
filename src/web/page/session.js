// ---- Session view: wire threads (left) + reconstructed conversation ----

// With replay active the session is rebuilt from the wire as of the
// cursor — the same buildSession path that renders mid-capture sessions
// live, so a partial history needs no special casing.
function getThreads() {
  // Cache on the anchor pair, not the raw cursor: every cursor position
  // between two boundaries sees the same wire, so scrubbing stays cheap.
  // A slice narrows the source to its window first — the session
  // rebuilds from exactly the pairs the slice (and its export) holds.
  const relevant = pairs.filter(p => p._cat === 'messages' || p._cat === 'tokens');
  const base = replay.active ? slicePairs(relevant) : relevant;
  const a = replay.active ? ((anchorAt(replayEvents(base), replay.cursor) || { id: '^' }).id) : 'live';
  const key = sessionRevision + ':' + a + (sliceActive() ? ':' + replay.sliceA + '-' + replay.sliceB : '');
  if (sessionCache.key !== key) {
    let src = replay.active ? visibleAt(base, replay.cursor) : base;
    if (replay.active && replayOriginal) src = src.map(p => p.id === replayOriginal.id ? replayOriginal : p);
    sessionCache = { key, threads: buildSession(src, CLIENT_WIRE).threads };
  }
  return sessionCache.threads;
}

// Default focus is ALWAYS the most recent session (session-tab design):
// when several session ids exist, the main-thread pick scopes to the one
// with the newest wire activity.
function newestMainThread(threads) {
  let sid = '';
  let at = -1;
  for (const t of threads) {
    if (t.sessionId && (t.lastAt || t.firstAt || 0) >= at) { at = t.lastAt || t.firstAt || 0; sid = t.sessionId; }
  }
  const scoped = sid ? threads.filter(t => t.sessionId === sid) : threads;
  return mainThread(scoped) || mainThread(threads);
}

// Resolve a URL key to a thread — shared by the sessions and context
// views (one key grammar, one resolution): exact key, short key
// ('<sid8>|<grouping>'), session-id prefix (+ optional sub thread-key),
// then the newest session's main thread.
function resolveThreadSel(threads, key, sub) {
  let sel = null;
  for (const t of threads) if (t.key === key) sel = t;
  if (!sel && key) {
    // Short thread key: '<sid8>|<grouping>' — what the URLs carry
    // (the full wire uuid in the hash was noise, and redacted traces
    // put literal **** in the URL bar). Full-key links stay valid via
    // the exact match above.
    const cut = key.indexOf('|');
    if (cut >= 0) {
      const sp = key.slice(0, cut), rest = key.slice(cut);
      for (const t of threads) {
        const tc = t.key.indexOf('|');
        if (tc >= 0 && t.key.slice(tc) === rest && t.key.slice(0, tc).lastIndexOf(sp, 0) === 0) { sel = t; break; }
      }
    }
  }
  if (!sel && key) {
    // Session-id prefix: /<sid8>[/<thread-key>] selects that session's
    // named thread, or its main thread.
    const st = threads.filter(t => t.sessionId && t.sessionId.lastIndexOf(key, 0) === 0);
    if (st.length) sel = (sub && st.find(t => t.key === sub || shortKeyStr(t.key) === sub)) || mainThread(st);
  }
  return sel || newestMainThread(threads);
}

function threadOptions(threads) {
  const groups = new Map();
  for (const t of threads) {
    const sid = t.sessionId || '';
    if (!groups.has(sid)) groups.set(sid, []);
    groups.get(sid).push(t);
  }
  let html = '';
  for (const [sid, list] of groups) {
    const emitted = new Set();
    const option = (t, depth) => {
      if (emitted.has(t.key)) return '';
      emitted.add(t.key);
      const chats = list.filter(x => x.kind === 'chat').length;
      const label = t.kind === 'chat' ? 'Main session' + (chats > 1 ? ' - ' + (t.label || shortModel(t.model)) : '') : (t.label || t.kind);
      let out = '<option value="' + escapeHtml(t.key) + '">' +
        escapeHtml('> '.repeat(Math.min(depth, 6)) + label) + '</option>';
      for (const child of list) if (child.agentOf && child.agentOf.thread === t.key) out += option(child, depth + 1);
      return out;
    };
    html += '<optgroup label="' + escapeHtml(sid ? 'Session ' + sid.slice(0, 8) : 'Threads') + '">';
    for (const t of list) if (!t.agentOf || !list.some(p => p.key === t.agentOf.thread)) html += option(t, 0);
    for (const t of list) html += option(t, 0);
    html += '</optgroup>';
  }
  return html;
}
function renderThreadNavigation(threads, selected) {
  const byKey = new Map(threads.map(t => [t.key, t]));
  const html = threadOptions(threads);
  if (threadJump.innerHTML !== html) threadJump.innerHTML = html;
  threadJump.disabled = !threads.length;
  threadJump.value = selected ? selected.key : '';
  threadJump.title = selected ? (selected.label || selected.kind) : 'Jump to thread';
  const parent = selected && selected.agentOf && byKey.get(selected.agentOf.thread);
  threadParent.hidden = !parent;
  if (parent) {
    threadParent.href = threadHash(parent.key);
    threadParent.dataset.key = parent.key;
    threadParent.dataset.tuid = selected.agentOf.toolUseId || '';
    threadParent.innerHTML = UI_ICONS.arrowLeft + '<span class="parent-label">Parent</span>';
    threadParent.title = 'Back to ' + (parent.kind === 'chat' ? 'main session' : parent.label || parent.kind) + ' at the dispatch';
    threadParent.setAttribute('aria-label', threadParent.title);
    threadParent.onclick = (e) => { closeThreadDrawer(); return window.jumpToParent(e, threadParent); };
  }
}

function showSession(key, sub) {
  if (replay.active && META.liveBodies === 'folded') {
    const all = fullThreads();
    const selected = resolveThreadSel(all, key || sessionSelKey, sub);
    const ids = new Set(selected ? selected.pairIds : []);
    const visible = visibleAt(slicePairs(pairs), replay.cursor).filter(p => ids.has(p.id));
    const anchor = visible.length ? visible.reduce((a, b) => a.request.timestamp > b.request.timestamp ? a : b) : null;
    if (replayLoad && (!anchor || replayLoad.id !== anchor.id)) { replayLoad.controller.abort(); replayLoad = null; }
    if (anchor && anchor.request.body && anchor.request.body._cctrace_stub && (!replayOriginal || replayOriginal.id !== anchor.id)) {
      renderThreadNavigation(all, selected);
      if (!replayLoad) {
        const load = { id: anchor.id, controller: new AbortController(), failed: false };
        replayLoad = load;
        replayOriginal = null;
        fetch('/api/pair/' + encodeURIComponent(anchor.id), { signal: load.controller.signal })
          .then(res => { if (!res.ok) throw new Error(String(res.status)); return res.json(); })
          .then(full => {
            if (replayLoad !== load || load.controller.signal.aborted || !replay.active) return;
            if (!full.request || full.request.body._cctrace_stub) throw new Error('original unavailable');
            replayOriginal = { ...full, _cat: anchor._cat };
            sessionRevision++;
            replayLoad = null;
            refreshReplay({ follow: false });
          }).catch(() => {
            if (replayLoad !== load || load.controller.signal.aborted) return;
            load.failed = true;
            showSession(key, sub);
          });
      }
      sessionChips.innerHTML = '';
      convoEl.innerHTML = '<div class="empty">' + (replayLoad && replayLoad.failed
        ? 'Original request could not be loaded. <a href="#/p/' + encodeURIComponent(anchor.id) + '">Inspect request</a>.'
        : 'Loading this moment from the trace…') + '</div>';
      return;
    }
  }
  const threads = getThreads();
  const navigationThreads = replay.active ? fullThreads() : threads;
  renderThreadNavigation(navigationThreads, resolveThreadSel(navigationThreads, key || (replay.active ? sessionSelKey : null), sub));
  if (!threads.length) {
    // The stage still stands while replaying: at a cursor before the
    // first response it says so, instead of blanking the column.
    threadsEl.innerHTML = stageHtml();
    sessionChips.innerHTML = '';
    convoEl.innerHTML = '<div class="empty">' + (replay.active
      ? 'Nothing on the wire yet at this moment \u2014 step forward (\u2192) or press play.'
      : 'No /v1/messages requests captured yet.') + '</div>';
    convoKey = null;
    tailPill.classList.remove('show');
    return;
  }
  let sel = resolveThreadSel(threads, key, sub);
  // Replaying: the SELECTION is the reader's, resolved once against the
  // whole capture. The cursored rebuild must never steal it — before the
  // selected thread's first response it resolves to the fallback, which
  // used to flip the rail, the convo AND the strip's axis to whatever
  // thread happened to exist at the cursor (rev 5).
  if (replay.active) {
    const want = resolveThreadSel(fullThreads(), key || sessionSelKey, sub);
    if (want) {
      sessionSelKey = want.key;
      const cur = threads.find(t => t.key === want.key);
      if (cur) sel = cur;
      else {
        // Not on the wire yet at this moment: the rail renders without a
        // selection to mark, the convo says so, the stage still stands.
        renderThreadsPane(threads, { key: want.key });
        sessionChips.innerHTML = '';
        convoEl.innerHTML = '<div class="empty">Nothing on this thread\u2019s wire yet at this moment \u2014 step forward (\u2192) or press play.</div>';
        convoKey = null;
        tailPill.classList.remove('show');
        renderReplayBar();
        return;
      }
    }
  }
  if (sessionSelKey !== sel.key) closeThreadDrawer();
  sessionSelKey = sel.key;
  agentThreadIndex = {};
  agentThreadStats = {};
  agentThreadMeta = {};
  for (const t of threads) {
    if (t.agentOf && t.agentOf.toolUseId) {
      agentThreadIndex[t.agentOf.toolUseId] = t.key;
      const u = t.usage || {};
      const n = loopCountOf(t);
      let s = n + ' turn' + (n === 1 ? '' : 's') + ' \u00b7 out ' + fmtCompact(u.output || 0);
      if (u.cost) s += ' \u00b7 ' + fmtCost(u.cost);
      const errs = (u.wireErrors || 0) + (u.toolErrors || 0) + (u.truncated || 0);
      if (errs) s += ' \u00b7 ' + errs + ' err';
      agentThreadStats[t.agentOf.toolUseId] = s;
      // A list: one Workflow call can spawn many threads.
      (agentThreadMeta[t.agentOf.toolUseId] = agentThreadMeta[t.agentOf.toolUseId] || []).push({ t: t, stats: s });
    }
  }
  renderThreadsPane(threads, sel);
  renderConvoPane(sel);
  // The strip is RULED by the selected thread (its extent is the axis)
  // and ghosts every other one, so a rail click repaints the whole bar —
  // keyed on the selection, so this is a no-op otherwise. Outside replay
  // the strip alone renders (rev 3): it is the view's overview; the
  // veil, the handle and the loop row wait for a cursor.
  if (replay.active) renderReplayBar();
  else { renderReplayStrip(); rpQueueSyncRead(); }
  if (pendingSessionFocus) {
    pendingSessionFocus = false;
    focusThreadsPane();
    // Live entry lands on the newest turn (terminal semantics); reading
    // modes (snapshot/view) keep their document position.
    if (!IS_READING) convoToBottom();
  }
}

// On entry the outline must answer "where am I": scroll the threads
// pane so the selected session/thread is in view. Instant — arrival
// positioning, not a jump. Live re-renders preserve scrollTop, so this
// runs once per entry into the sessions view.
let pendingSessionFocus = false;
function focusThreadsPane() {
  const el = threadsEl.querySelector && (
    threadsEl.querySelector('.thread.selected') ||
    threadsEl.querySelector('details.sess.selected'));
  if (!el || !el.getBoundingClientRect) return;
  const top = el.getBoundingClientRect().top - threadsEl.getBoundingClientRect().top;
  threadsEl.scrollTop = Math.max(0, threadsEl.scrollTop + top - 8);
}
