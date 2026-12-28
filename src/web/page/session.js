// ---- Session view: wire threads (left) + reconstructed conversation ----

// With replay active the session is rebuilt from the wire as of the
// cursor — the same buildSession path that renders mid-capture sessions
// live, so a partial history needs no special casing.
function getThreads() {
  // Cache on the anchor pair, not the raw cursor: every cursor position
  // between two boundaries sees the same wire, so scrubbing stays cheap.
  // A slice narrows the source to its window first — the session
  // rebuilds from exactly the pairs the slice (and its export) holds.
  if (!replay.active && !sliceActive() && sessionCache.key === sessionRevision + ':live') return sessionCache.threads;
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

// ---- The address book of a thread ----
// Asks and steps, numbered once and read by every view: the outline, the
// conversation, the request table, the context chart. byPair maps a wire
// request to { ord, step, vi }; loops carry what an ask came to.
const addrCache = new Map();
const ADDR_KEEP = 60;
function threadAddr(t) {
  const key = (t.turns || []).length + ':' + (t.pairIds || []).length + ':' + sessionRevision;
  const hit = addrCache.get(t.key);
  if (hit && hit.key === key) return hit;
  const vis = (t.turns || []).filter(x => !x.toolResultsOnly);
  const ts = turnTimes(vis);
  const results = buildToolResultIndex(t.turns || []);
  const byPair = {}, at = [], loops = [], ids = {}, saidBy = {};
  const raw = loopTurns(vis);
  for (let li = 0; li < raw.length; li++) {
    const L = raw[li];
    const first = L.head != null ? L.head : L.members[0];
    let cost = 0, calls = 0, errors = 0, t0 = 0, t1 = 0;
    if (L.head != null) at[L.head] = { ord: li, step: 0, kind: 'ask', injected: L.headInjected || '' };
    let said = '';
    for (const v of L.members) {
      const turn = vis[v];
      if (L.said[v]) said = L.said[v];
      const step = (L.steps && L.steps[v]) || 0;
      at[v] = { ord: li, step, kind: v === L.final ? 'final' : 'mid', injected: L.injected[v] || '', said: L.said[v] || '' };
      if (!turn || turn.role !== 'assistant') continue;
      for (const b of turn.blocks || []) if (b && b.type === 'tool_use') { calls++; if (b.id) ids[b.id] = 1; if (b.id && results[b.id] && results[b.id].is_error) errors++; }
      const p = turn.pairId ? pairOf(turn.pairId) : null;
      if (!p) continue;
      byPair[turn.pairId] = { ord: li, step, vi: v };
      if (said) { saidBy[turn.pairId] = said; said = ''; } // the request that took the words along
      const sc = stepCost(p);
      if (sc) cost += sc.total;
      if (!t0) t0 = pairStartMs(p);
      t1 = Math.max(t1, pairEndMs(p));
    }
    const head = L.head != null ? vis[L.head] : null;
    loops.push({
      ord: li, head: L.head, final: L.final, first, members: L.members, steps: L.stepCount || 0, injected: L.headInjected || '',
      text: head ? (turnSnippet(head.blocks) || firstUserText(head.blocks) || '').replace(/\s+/g, ' ').slice(0, 200) : '',
      cost, calls, errors, t0: t0 || (first != null && ts[first] ? ts[first] * 1000 : 0), t1,
    });
  }
  // A request whose reply could not be matched to a turn was still paid for
  // and waited on: it counts toward the ask it was sent under. One that left
  // the history or failed is told on its own line instead.
  const told = {};
  for (const r of t.rewound || []) told[r.pairId] = 1;
  for (const e of t.failed || []) told[e.pairId] = 1;
  for (const id of t.pairIds || []) {
    const p = byPair[id] || told[id] ? null : pairOf(id);
    if (!p || !loops.length) continue;
    const L = loops.find(x => x.t1 >= pairStartMs(p)) || loops[loops.length - 1];
    const sc = stepCost(p);
    if (sc) L.cost += sc.total;
    L.t0 = Math.min(L.t0 || Infinity, pairStartMs(p));
    L.t1 = Math.max(L.t1, pairEndMs(p));
  }
  const out = { key, vis, ts, at, byPair, saidBy, loops, results, calls: ids };
  addrCache.delete(t.key);
  addrCache.set(t.key, out);
  while (addrCache.size > ADDR_KEEP) addrCache.delete(addrCache.keys().next().value);
  return out;
}

// What a step did, in one line of HTML: its own first words, else the tools
// it called.
function stepLabel(turn) {
  for (const b of turn.blocks || []) {
    if (b && b.type === 'text' && b.text && String(b.text).trim()) {
      return escapeHtml(String(b.text).replace(/[*`#]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 160));
    }
  }
  return turnToolLabel(turn) || ((turn.blocks || []).some(b => b && b.type === 'thinking' && b.thinking) ? 'Thinking' : '');
}

// The thread a wire request belongs to (null for traffic outside any).
let pairThread = { of: null, map: new Map() };
function threadOfPair(id) {
  const threads = getThreads();
  if (pairThread.of !== threads) {
    const map = new Map();
    for (const t of threads) for (const p of t.pairIds || []) if (!map.has(p)) map.set(p, t);
    pairThread = { of: threads, map };
  }
  return pairThread.map.get(id) || null;
}
function hasConversation() {
  for (const p of pairs) if (p._cat === 'messages') return getThreads().some(t => t.kind === 'chat');
  return false;
}

// Default focus is ALWAYS the most recent session (session-tab design):
// when several session ids exist, the main-thread pick scopes to the one
// with the newest wire activity.
// Where the page opens: the newest session that got an answer. A failed
// side request is newer than the run it belongs to more often than not.
function newestMainThread(threads) {
  let sid = '';
  let at = -1;
  const answered = threads.filter(t => t.kind === 'chat' && t.turns.some(x => x.role === 'assistant'));
  for (const t of answered.length ? answered : threads) {
    if (t.sessionId && (t.lastAt || t.firstAt || 0) >= at) { at = t.lastAt || t.firstAt || 0; sid = t.sessionId; }
  }
  const scoped = sid ? threads.filter(t => t.sessionId === sid) : threads;
  return mainThread(scoped) || mainThread(threads);
}

// The thread a URL key names, or null: exact key, short key
// ('<sid8>|<grouping>'), session-id prefix (+ optional sub thread-key).
// One key grammar for the session and context views.
function findThread(threads, key, sub) {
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
  return sel;
}
// The page's own selection, which may have gone (a purge, a moment before the
// thread began): then the newest session. A key out of the URL never comes
// here unresolved; missingKey below catches it first.
function resolveThreadSel(threads, key, sub) {
  return findThread(threads, key, sub) || newestMainThread(threads);
}

// ---- A link to a session this page does not have ----
// The URL named one session. Showing another in its place is the worst thing
// this page can do, so it says what happened, finds the run that has the
// session, and goes there when there is exactly one.
let missingKey = null;   // the key from the URL that nothing here answers to
let missingPlaces = null; // where it is: null = still asking
let dataIn = false;      // the first load landed; before it nothing is missing
function checkKey(key, sub) {
  const known = !key || !dataIn || findThread(replay.active ? fullThreads() : getThreads(), key, sub);
  if (known) { missingKey = null; return true; }
  if (missingKey !== key) {
    missingKey = key;
    missingPlaces = null;
    askWhere(key);
  }
  return false;
}
function askWhere(key) {
  const sid = key.split('|')[0];
  const done = (list) => {
    if (missingKey !== key) return;
    missingPlaces = list;
    const to = list.filter(p => !p.self);
    if (list.length === 1 && to.length === 1) { location.replace(placeUrl(to[0], sid)); return; }
    paintMissing();
  };
  if (!/^https?:$/.test(location.protocol)) { done([]); return; }
  fetch('/api/where?sid=' + encodeURIComponent(sid)).then(r => r.ok ? r.json() : []).then(done).catch(() => done([]));
}
function placeUrl(p, sid) {
  const hash = '#/session/' + encodeURIComponent(sid.length > 8 ? sid : p.sessionId.slice(0, 8));
  return p.kind === 'live' ? location.protocol + '//' + location.hostname + ':' + Number(p.port) + '/trace' + hash : '/view/' + encodeURIComponent(p.id) + hash;
}
function missingHtml() {
  const sid = missingKey.split('|')[0];
  const here = META.project ? 'This page is ' + META.project + (location.port ? ', port ' + location.port : '') + '.' : '';
  const own = missingPlaces && missingPlaces.some(p => p.self);
  const list = (missingPlaces || []).filter(p => !p.self);
  // This very run is known to carry it, or nobody is: its first request may
  // simply not have been sent yet.
  const next = missingPlaces === null ? 'Looking for the run that has it\u2026'
    : list.length ? 'More than one session starts with these characters:'
    : IS_READING ? 'No run on this machine has it.'
    : own ? 'Its requests are not on this page yet.' : 'No run on this machine has it yet. If it just started, it opens here with its first request.';
  return '<div class="missing"><h2>Session <span class="mono">' + escapeHtml(sid.slice(0, 13)) + '</span> is not in this run</h2>' +
    '<p>' + escapeHtml(here) + ' ' + next + '</p>' +
    (list.length ? '<ul>' + list.map(p => '<li><a href="' + escapeHtml(placeUrl(p, p.sessionId)) + '"><span class="mono">' + escapeHtml(p.sessionId.slice(0, 13)) + '</span> ' +
      escapeHtml(p.project) + (p.kind === 'live' ? ', live on :' + Number(p.port) : '') + '</a>' + (p.title ? '<div>' + escapeHtml(promptLine(p.title)) + '</div>' : '') + '</li>').join('') + '</ul>' : '') +
    '<p>' + (pairs.length ? '<a href="#/session">Read this run instead</a> \u00b7 ' : '') + '<a href="/dashboard">All runs</a></p></div>';
}
function paintMissing() {
  if (!missingKey) return;
  if (view === 'context') { contextEl.innerHTML = missingHtml(); return; }
  threadsEl.innerHTML = '';
  sessionChips.innerHTML = '';
  threadJump.hidden = true;
  threadParent.hidden = true;
  convoEl.innerHTML = missingHtml();
  convoKey = null;
  convoParts = null;
  rpBar.classList.add('rp-empty');
  tailPill.classList.remove('show');
  document.body.classList.add('is-missing');
}

// A session's one conversation is "Main session"; when it holds several
// (/clear, a resumed fork), each is known by what it opened with.
function threadName(t, chats) {
  if (t.kind !== 'chat') return t.label || t.kind;
  if (t.agentOf) return t.label || 'subagent';
  const first = chats > 1 ? threadAddr(t).loops.find(L => L.text && !L.injected) : null;
  return first ? promptLine(first.text).slice(0, 80) : 'Main session';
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
      const label = threadName(t, chats);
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
  threadJump.hidden = threads.length < 2;
  threadJump.value = selected ? selected.key : '';
  threadJump.title = 'Thread';
  const parent = selected && selected.agentOf && byKey.get(selected.agentOf.thread);
  threadParent.hidden = !parent;
  if (parent) {
    threadParent.href = threadHash(parent.key);
    threadParent.dataset.key = parent.key;
    threadParent.dataset.tuid = selected.agentOf.toolUseId || '';
    threadParent.innerHTML = UI_ICONS.arrowLeft + 'Parent';
    threadParent.title = 'Back to ' + (parent.kind === 'chat' ? 'main session' : parent.label || parent.kind);
    threadParent.setAttribute('aria-label', threadParent.title);
    threadParent.onclick = (e) => { closeThreadDrawer(); return window.jumpToParent(e, threadParent); };
  }
}

function showSession(key, sub) {
  // A session that was missing when the link was opened may have begun since.
  if (missingKey) {
    const want = missingKey;
    if (!checkKey(want, sub)) { paintMissing(); return; }
    key = want;
    pendingSessionFocus = true;
  }
  document.body.classList.remove('is-missing');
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
        : 'Loading this moment from the trace\u2026') + '</div>';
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
      ? 'Nothing on the wire yet at this moment. Step forward (\u2192) or press play.'
      : 'No model calls captured yet') + '</div>';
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
        convoEl.innerHTML = '<div class="empty">Nothing on this thread yet at this moment. Step forward (\u2192) or press play.</div>';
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
      let s = n + ' turn' + (n === 1 ? '' : 's');
      if (u.cost) s += ' \u00b7 ' + fmtCost(u.cost);
      const errs = (u.wireErrors || 0) + (u.toolErrors || 0) + (u.truncated || 0);
      if (errs) s += ' \u00b7 ' + errs + ' error' + (errs === 1 ? '' : 's');
      agentThreadStats[t.agentOf.toolUseId] = s;
      // A list: one Workflow call can spawn many threads.
      (agentThreadMeta[t.agentOf.toolUseId] = agentThreadMeta[t.agentOf.toolUseId] || []).push({ t: t, stats: s });
    }
  }
  convoTime = threadTimeSplit(sel, pairOf);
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
    // A step picked in another view is where this one opens. Otherwise live
    // entry lands on the newest turn and a saved trace opens at the top.
    const at = stepId ? threadAddr(sel).byPair[stepId] : null;
    if (at) convoToTurn(at.vi, true);
    else if (!IS_READING) convoToBottom();
    focusThreadsPane();
  }
}

// On entry the outline must answer "where am I": scroll the threads
// pane so the selected session/thread is in view. Instant — arrival
// positioning, not a jump. Live re-renders preserve scrollTop, so this
// runs once per entry into the sessions view.
let pendingSessionFocus = false;
function focusThreadsPane() {
  const el = threadsEl.querySelector && (
    threadsEl.querySelector('.orow.picked') ||
    threadsEl.querySelector('.orow-thread.selected') ||
    threadsEl.querySelector('details.osess.selected'));
  if (!el || !el.getBoundingClientRect) return;
  const top = el.getBoundingClientRect().top - threadsEl.getBoundingClientRect().top;
  threadsEl.scrollTop = Math.max(0, threadsEl.scrollTop + top - 8);
}
