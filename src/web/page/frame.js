const $id = (id) => document.getElementById(id);
const statusEl = $id('status');
const statsEl = $id('stats');
const pairsEl = $id('pairs');
const detailEl = $id('detail');
// The run id in the URL when this page came from /view/<run-id>: what a
// folded body's "load the original" fetch is addressed to. Empty on a live
// page or a file:// snapshot, where there is nothing to fetch from.
const VIEW_RUN = (function () {
  const path = (typeof location !== 'undefined' && location.pathname) || '';
  if (path.indexOf('/view/') !== 0) return '';
  const rest = path.slice(6);
  const cut = rest.indexOf('/');
  return decodeURIComponent(cut === -1 ? rest : rest.slice(0, cut));
})();
const threadsEl = $id('threads');
const convoEl = $id('convo');
const tailPill = $id('tail-pill');
const replayToggle = $id('replay-toggle');
const rpPlay = $id('rp-play');
const rpRestart = $id('rp-restart');
const rpExit = $id('rp-exit');
const rpLanes = $id('rp-lanes');
const rpBar = $id('replay-bar');
const rpGut = $id('rp-gut');
const rpScroll = $id('rp-scroll');
const rpTrack = $id('rp-lanes-track');
const rpBody = $id('rp-lanes-body');
const rpAxis = $id('rp-axis');
const rpRules = $id('rp-rules');
const rpBreaks = $id('rp-breaks');
const rpVeil = $id('rp-veil');
const rpHandle = $id('rp-handle');
const rpRead = $id('rp-read');
const rpTime = $id('rp-time');
const rpEnd = $id('rp-end');
const rpLive = $id('rp-live');
const rpSlice = $id('rp-slice');
const pulseEl = $id('pulse');
const rpSliceChip = $id('rp-slice-chip');
const filterEl = $id('filter');
const autoScrollBtn = $id('autoscroll');
const clearBtn = $id('clear');
const priorToggle = $id('prior-toggle');
const bgToggle = $id('bg-toggle');
const catsEl = $id('cats');
const themeToggle = $id('theme-toggle');
const tabRequests = $id('tab-requests');
const tabSession = $id('tab-session');
const tabContext = $id('tab-context');
const contextEl = $id('context-view');
const threadsToggle = $id('threads-toggle');
const threadJump = $id('thread-jump');
const sessionChips = $id('session-chips');
const threadParent = $id('thread-parent');
const focusToggle = $id('focus-toggle');

// ---- Outline and focus ----
// The outline's open state is a preference. Focus is a moment: it hides the
// bar and the outline without touching that preference, and Esc ends it.
const narrowNavigation = () => !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches);
try { document.body.classList.toggle('threads-collapsed', localStorage.getItem('cctrace-threads-collapsed') === '1'); } catch (_) {}
function outlineOpen() {
  if (narrowNavigation()) return document.body.classList.contains('threads-mobile-open');
  return !document.body.classList.contains('present') && !document.body.classList.contains('threads-collapsed');
}
function paintThreadsToggle() {
  const open = outlineOpen();
  threadsToggle.setAttribute('aria-expanded', String(open));
  threadsToggle.setAttribute('aria-label', (open ? 'Hide' : 'Show') + ' outline');
  threadsToggle.title = (open ? 'Hide' : 'Show') + ' outline ([)';
}
function closeThreadDrawer() {
  document.body.classList.remove('threads-mobile-open');
  paintThreadsToggle();
}
function setFocus(on) {
  document.body.classList.toggle('present', on);
  focusToggle.setAttribute('aria-pressed', String(on));
  closeThreadDrawer();
}
function toggleOutline() {
  const body = document.body.classList;
  if (body.contains('present')) setFocus(false);
  else if (narrowNavigation()) body.toggle('threads-mobile-open');
  else {
    const collapsed = body.toggle('threads-collapsed');
    try { localStorage.setItem('cctrace-threads-collapsed', collapsed ? '1' : '0'); } catch (_) {}
  }
  paintThreadsToggle();
}
threadsToggle.onclick = toggleOutline;
focusToggle.onclick = () => { closeMenus(); setFocus(!document.body.classList.contains('present')); };
$id('threads-dismiss').onclick = closeThreadDrawer;
threadsEl.addEventListener('click', (e) => {
  if (e.target && e.target.closest && e.target.closest('a.orow-thread, a.orow-agent')) closeThreadDrawer();
});
threadJump.onchange = () => { closeThreadDrawer(); location.hash = threadHash(threadJump.value); };
if (window.matchMedia) window.matchMedia('(max-width: 760px)').addEventListener('change', closeThreadDrawer);
paintThreadsToggle();

// The runs page only exists where a server answers it: a snapshot opened
// from disk has no routes to link to.
if (location.protocol === 'http:' || location.protocol === 'https:') {
  $id('tab-runs').hidden = false;
  $id('dash-link').hidden = false;
} else {
  $id('mark').removeAttribute('href');
}

// ---- Menus: one open at a time, a click outside or Esc closes ----
const actionsToggle = $id('actions-toggle');
const actMenu = $id('act-menu');
const whoBtn = $id('who-btn');
const whoMenu = $id('who-menu');
const MENUS = [[actionsToggle, actMenu, () => renderActMenu()], [whoBtn, whoMenu, () => renderWho()]];
function openMenu() { return MENUS.find(m => m[1].classList.contains('open')) || null; }
function closeMenus() {
  for (const [btn, menu] of MENUS) { menu.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); }
}
for (const [btn, menu, fill] of MENUS) {
  btn.onclick = (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    const open = !menu.classList.contains('open');
    closeMenus();
    if (!open) return;
    fill();
    menu.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
  };
  menu.onclick = (e) => { e.stopPropagation(); };
}
document.addEventListener('click', closeMenus);

// Theme: system, light, dark, in one menu row that cycles.
function getThemePref() { return localStorage.getItem('cctrace-theme') || 'system'; }
function applyTheme(pref) {
  if (pref === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', pref);
  themeToggle.innerHTML = '<span class="mi-l">Theme</span><span class="mi-r">' + pref + '</span>';
  themeToggle.setAttribute('aria-label', 'Theme: ' + pref);
}
themeToggle.onclick = function() {
  const order = ['system', 'light', 'dark'];
  const next = order[(order.indexOf(getThemePref()) + 1) % 3];
  localStorage.setItem('cctrace-theme', next);
  applyTheme(next);
};
applyTheme(getThemePref());

// ---- Mask: blur identity for screen sharing ----
// Display-layer courtesy only (capture-time redaction is src/redact.ts):
// blurs [data-mask] values; hovering one reveals it deliberately. What masks
// is a set the user owns. Session ids are off by default: a local uuid is
// not a credential, and a blurred id reads worse than it protects.
const maskToggle = $id('mask-toggle');
const maskKeysEl = $id('mask-keys');
const MASK_KEYS = [
  { k: 'title', label: 'project and title' },
  { k: 'sid', label: 'session ids' },
  { k: 'usage', label: 'usage and credits' },
];
function maskKeySet() {
  try {
    const v = JSON.parse(localStorage.getItem('cctrace-mask-keys') || 'null');
    if (Array.isArray(v)) return v;
  } catch {}
  return ['title', 'usage'];
}
function applyMask(on) {
  const keys = maskKeySet();
  document.body.classList.toggle('masked', on);
  for (const mk of MASK_KEYS) document.body.classList.toggle('mask-' + mk.k, on && keys.indexOf(mk.k) !== -1);
  maskToggle.innerHTML = '<span class="mi-l">Mask identity</span><span class="mi-r">' + (on ? 'on' : 'off') + '</span>';
  maskToggle.setAttribute('aria-pressed', String(on));
  maskKeysEl.innerHTML = !on ? '' : MASK_KEYS.map(mk =>
    '<label class="mi mi-sub"><input type="checkbox" data-mk="' + mk.k + '"' + (keys.indexOf(mk.k) !== -1 ? ' checked' : '') + '>' + mk.label + '</label>').join('');
  maskKeysEl.querySelectorAll('input[data-mk]').forEach(inp => {
    inp.onchange = function() {
      const set = maskKeySet().filter(k => k !== inp.dataset.mk);
      if (inp.checked) set.push(inp.dataset.mk);
      localStorage.setItem('cctrace-mask-keys', JSON.stringify(set));
      applyMask(true);
    };
  });
}
maskToggle.onclick = function() {
  const on = !document.body.classList.contains('masked');
  localStorage.setItem('cctrace-mask', on ? '1' : '0');
  applyMask(on);
};
applyMask(localStorage.getItem('cctrace-mask') === '1');

// ---- Keyboard card ----
const KEYS = [
  ['Anywhere', [['/', 'find or filter'], ['?', 'this card'], ['Esc', 'close the innermost thing']]],
  ['Session', [['j k', 'next, previous step'], ['u p', 'next, previous ask'], ['g G', 'top, bottom'], ['s', 'system prompt and tools'],
    ['Enter', 'open the request behind this step'], ['[', 'show or hide the outline'], ['{ }', 'newer, older session'], ['f', 'focus on reading']]],
  ['Replay', [['Space', 'play or pause'], ['\u2190 \u2192', 'step through this thread'], ['Shift \u2190 \u2192', 'step every request'],
    ['[ ]', 'previous, next ask'], ['Home End', 'start, end of the tape']]],
  ['Context', [['\u2190 \u2192', 'previous, next request'], ['1 2 3', 'window, stream, events']]],
  ['Requests', [['j k', 'next, previous row'], ['Enter', 'open the row']]],
];
const keysEl = $id('keys');
let keysOpen = false;
function toggleKeys(on) {
  keysOpen = on === undefined ? !keysOpen : on;
  keysEl.hidden = !keysOpen;
  if (keysOpen && !keysEl.innerHTML) {
    keysEl.innerHTML = KEYS.map(([name, rows]) => '<section><h2>' + name + '</h2>' +
      rows.map(([k, what]) => '<div class="key-row"><kbd>' + escapeHtml(k) + '</kbd><span>' + what + '</span></div>').join('') + '</section>').join('');
  }
}
$id('keys-toggle').onclick = () => { closeMenus(); toggleKeys(true); };
keysEl.onclick = () => toggleKeys(false);

// ---- Trace actions: the CLI's surface, runnable from the page ----
// Downloads stream from the server with the CLI's redaction rules.
// Housekeeping runs here: category purge rides /api/purge (memory + file
// rewrite + broadcast), compact is plan, confirm, apply against /api/compact.
// merge and compress stay in the terminal: they sweep the whole log dir,
// which is more than a page should reach for. A snapshot has no server, so
// it gets none of this.
const NOISE_CATS = ['telemetry', 'tokens', 'external'];
function renderActMenu() {
  const box = $id('act-run');
  if (IS_SNAPSHOT) { box.innerHTML = ''; return; }
  const counts = {};
  for (const c of NOISE_CATS) counts[c] = 0;
  for (const p of pairs) if (counts[p._cat] !== undefined) counts[p._cat]++;
  // One .jsonl (wire pairs, merge format) and one .md (readable transcript)
  // per session on the page, newest first.
  const dumpSids = [];
  const seenSid = {};
  for (let i = pairs.length - 1; i >= 0; i--) {
    const s = extractSessionId(pairs[i], CLIENT_WIRE);
    if (s && !seenSid[s]) { seenSid[s] = 1; dumpSids.push(s); }
  }
  const item = (tag, attrs, label, hint) => '<' + tag + ' class="mi" ' + attrs + '><span class="mi-l">' + label + '</span><span class="mi-r">' + hint + '</span></' + tag + '>';
  const sidOf = (s) => '<span data-mask="sid">' + escapeHtml(s.slice(0, 8)) + '</span>';
  box.innerHTML = '<hr><h2>Download</h2>' +
    dumpSids.slice(0, 4).map(s =>
      item('a', 'href="/api/session.md?sid=' + encodeURIComponent(s) + '"', 'Transcript ' + sidOf(s), '.md') +
      item('a', 'href="/api/session.jsonl?sid=' + encodeURIComponent(s) + '"', 'Requests of ' + sidOf(s), '.jsonl')).join('') +
    (dumpSids.length > 4 ? '<div class="mi mi-text"><span class="mi-l">' + (dumpSids.length - 4) + ' older sessions</span><span class="mi-r mono">cctrace merge</span></div>' : '') +
    item('a', 'href="/api/snapshot.html"', 'This page, offline', '.html') +
    item('a', 'href="/api/spec.md"', 'Wire spec', '.md') +
    item('a', 'href="/api/spec.json"', 'Wire spec', '.json') +
    '<hr><h2>Rewrite this trace</h2>' +
    NOISE_CATS.map(c => item('button', counts[c] ? 'data-purgecat="' + c + '"' : 'disabled', 'Purge ' + CAT_BY_ID[c].label.toLowerCase(), counts[c] ? counts[c] + ' requests' : 'none')).join('') +
    item('button', 'data-compact="plan"', 'Compact bodies', 'plan first');
  box.querySelectorAll('button[data-purgecat]').forEach(btn => {
    btn.onclick = function() {
      const cat = btn.dataset.purgecat;
      const ids = pairs.filter(p => p._cat === cat).map(p => p.id).filter(Boolean);
      if (!ids.length) return;
      if (!confirm('Purge ' + ids.length + ' ' + cat + ' request' + (ids.length === 1 ? '' : 's') + ' from the trace?\n\nThis deletes them from the page AND rewrites the .jsonl trace file(s). There is no undo.')) return;
      fetch('/api/purge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
        .then(r => r.json())
        .then(() => renderActMenu())
        .catch(() => { btn.querySelector('.mi-r').textContent = 'failed, see the server log'; });
    };
  });
  const cbtn = box.querySelector('button[data-compact]');
  if (cbtn) cbtn.onclick = function() {
    const hint = cbtn.querySelector('.mi-r');
    const post = (body) => fetch('/api/compact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then(r => r.json());
    const failed = () => { hint.textContent = 'failed, see the server log'; };
    if (cbtn.dataset.compact === 'plan') {
      hint.textContent = 'planning\u2026';
      post('{}').then(plan => {
        if (!plan.stubbed && !plan.collapsed) { hint.textContent = 'nothing to fold'; return; }
        cbtn.dataset.compact = 'apply';
        hint.textContent = 'click again: fold ' + (plan.stubbed + plan.collapsed) + ', save ' + fmtBytes(plan.savedBytes);
      }).catch(failed);
    } else {
      hint.textContent = 'applying\u2026';
      post('{"apply":true}').then(res => {
        cbtn.dataset.compact = 'plan';
        hint.textContent = 'saved ' + fmtBytes(res.savedBytes) + (res.skipped ? ', ' + res.skipped + ' skipped (changed mid-flight)' : '');
      }).catch(failed);
    }
  };
}

// ---- Identity: what am I looking at ----

const ctxEl = $id('ctx');

// The session the client is in right now: newest live pair wins; prior-run
// pairs are the fallback so view-rebuilt snapshots still show an id.
function currentSessionId() {
  let prior = '';
  for (let i = pairs.length - 1; i >= 0; i--) {
    const sid = extractSessionId(pairs[i], CLIENT_WIRE);
    if (!sid) continue;
    if (!pairs[i].prior) return sid;
    if (!prior) prior = sid;
  }
  return prior;
}

// The traced client: newest labeled pair wins, the run meta is the fallback.
// Old traces carry no label: show nothing rather than guess.
function currentClient() {
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i].client) return pairs[i].client;
  }
  return META.client || '';
}

// ---- Run totals, in the bar ----
// Cost first: it is the number people come for. The hover carries the full
// breakdown. Call info and cost are memoized per pair (extractCallInfo
// parses SSE, too heavy to redo for every arriving pair times every pair).
function renderStats() {
  let calls = 0, inTok = 0, outTok = 0, cr = 0, cw = 0, think = 0, cost = 0, errs = 0;
  let t0 = Infinity, t1 = 0;
  for (const p of pairs) {
    const ts = p.request.timestamp || 0;
    if (ts) { if (ts < t0) t0 = ts; if (ts > t1) t1 = ts; }
    if (!p.response || p.response.status >= 400) errs++;
    if (p._cat !== 'messages') continue;
    const m = p._ci || (p._ci = extractCallInfo(p));
    calls++;
    inTok += m.input || 0; outTok += m.output || 0;
    cr += m.cacheRead || 0; cw += m.cacheWrite || 0; think += m.thinking || 0;
    const sc = stepCost(p);
    cost += sc ? sc.total : 0;
  }
  // "in" is TOTAL input: uncached + cache read + cache written, the same
  // number the exit report and the runs page call in.
  const totalIn = inTok + cr + cw;
  const bits = [];
  if (cost > 0) bits.push(fmtCost(cost));
  if (calls) {
    bits.push(fmtCompact(totalIn) + ' in');
    bits.push(fmtCompact(outTok) + ' out');
  }
  bits.push(pairs.length + ' request' + (pairs.length === 1 ? '' : 's'));
  const tip = ['This run'];
  tip.push('requests: ' + pairs.length + ', ' + calls + ' to a model' + (errs ? ', ' + errs + ' failed' : ''));
  if (calls) {
    tip.push('input: ' + totalIn.toLocaleString());
    if (cr || cw) {
      tip.push('uncached: ' + inTok.toLocaleString());
      tip.push('cache read: ' + cr.toLocaleString());
      tip.push('cache write: ' + cw.toLocaleString());
    }
    tip.push('output: ' + outTok.toLocaleString() + (think ? ' (' + think.toLocaleString() + ' thinking)' : ''));
    if (cost > 0) tip.push('est. cost: ' + fmtCost(cost) + ' at list price');
  }
  if (t0 !== Infinity && t1 > t0) tip.push('span: ' + fmtDateTime(new Date(t0 * 1000)) + ' \u2013 ' + fmtTime(new Date(t1 * 1000)));
  if (traceBytes > 0) {
    const disk = META.traceDiskBytes || 0;
    tip.push('trace file: ' + fmtBytes(traceBytes) + (disk > 0 && disk !== traceBytes ? ', ' + fmtBytes(disk) + ' on disk' : ''));
  }
  statsEl.innerHTML = bits.map(t => '<span>' + escapeHtml(t) + '</span>').join('');
  statsEl.dataset.tip = tip.join('\n');
}

// The human's first real prompt on this run: the trace's identity when no
// one has titled the session yet (the same value the registry stamps, from
// the same function). Memoized; rescans until found.
let runPromptText = '', runPromptScan = -1;
function runPrompt() {
  if (runPromptText || runPromptScan === pairs.length) return runPromptText;
  runPromptScan = pairs.length;
  for (const p of pairs) {
    if (p._cat !== 'messages') continue;
    let s = '';
    try { s = firstPromptOfPair(p); } catch (_) {}
    if (s) { runPromptText = promptLine(s); return runPromptText; }
  }
  return '';
}
function runStartedAt() {
  let t0 = 0;
  for (const p of pairs) {
    const ts = (p.request && p.request.timestamp) || 0;
    if (ts && (!t0 || ts < t0)) t0 = ts;
  }
  return t0;
}

// `project / title`: a place and a subject. The title is the session's
// generated name, else the human's own opening words, else the trace file.
let ctxKey = null;
function renderCtx() {
  const sid = currentSessionId();
  const client = currentClient();
  const label = clientLabel(client, CLIENT_WIRE);
  const name = META.sessionTitle || runPrompt();
  const key = client + '|' + sid + '|' + name;
  if (key === ctxKey) return;
  ctxKey = key;
  const place = META.project || '';
  const tab = [name ? name.slice(0, 80) : '', place, label, !name && sid ? sid.slice(0, 8) : ''].filter(Boolean);
  document.title = tab.length ? tab.join(' \u00b7 ') + ' \u00b7 cctrace' : 'cctrace';
  const subject = name || META.traceFile || (sid ? sid.slice(0, 8) : 'waiting for the first request');
  ctxEl.innerHTML =
    (client ? '<span class="runid-mark" title="' + escapeHtml(label) + '">' + (CLIENT_ICONS[client] || '') + '</span>' : '') +
    (place ? '<span class="runid-name" data-mask="title">' + escapeHtml(place) + '</span><span class="runid-sep">/</span>' : '') +
    '<span class="runid-title" data-mask="title">' + escapeHtml(subject.slice(0, 200)) + '</span>';
  if (whoMenu.classList.contains('open')) renderWho();
}

// The identity menu: the facts behind that line, each one click from the
// clipboard, then where else you can go.
function renderWho() {
  const sid = currentSessionId();
  const label = clientLabel(currentClient(), CLIENT_WIRE);
  const started = runStartedAt();
  const rel = META.traceRelPath || META.traceFile || '';
  const row = (k, v, copy, mask) => !v ? '' :
    '<' + (copy ? 'button' : 'div') + ' class="mi' + (copy ? '' : ' mi-text') + '"' + (copy ? ' data-copy="' + escapeHtml(copy) + '" title="' + escapeHtml(copy) + '\n---\n> click copies it"' : '') + '>' +
    '<span class="mi-l">' + k + '</span><span class="mi-r mono"' + (mask ? ' data-mask="' + mask + '"' : '') + '>' + escapeHtml(v) + '</span></' + (copy ? 'button' : 'div') + '>';
  $id('who-facts').innerHTML =
    row('Project', META.projectPath || META.project || '', META.projectPath, 'title') +
    row('Session', sid ? sid.slice(0, 8) : '', sid, 'sid') +
    row('Trace', META.traceFile || rel, rel, 'title') +
    row('Client', label) +
    row('Started', started ? fmtDateTime(new Date(started * 1000)) : '') +
    pageNote();
  $id('who-facts').querySelectorAll('button[data-copy]').forEach(b => {
    b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => {
      const r = b.querySelector('.mi-r'), was = r.textContent;
      b.classList.add('copied'); r.textContent = 'copied';
      setTimeout(() => { b.classList.remove('copied'); r.textContent = was; }, 1200);
    });
  });
}

// How this page was built from the trace, when that is not simply "all of
// it". Bodies a later request re-sent are put away (nothing is missing), so
// that reading lives in the menu; a page that holds only the newest slice of
// the trace says so in the bar.
function pageNote() {
  if (META.liveBodies === 'folded') {
    return '<div class="mi mi-text" title="Full request bodies stay on disk. Open a folded request and load the original to inspect it.&#10;--live-bodies full keeps every body in the live view."><span class="mi-l">Request bodies</span><span class="mi-r">on demand</span></div>';
  }
  const f = META.folded;
  if (!f) return '';
  const here = (typeof location !== 'undefined' && location.pathname) || '';
  const n = f.superseded + f.budgeted;
  const tip = 'Folded view\nEvery request of this session is on the page. ' + n + ' request bodies are put away: ' +
    fmtBytes(f.foldedBytes) + ' that a later request re-sent anyway' + (f.budgeted ? ', plus the oldest bodies past the page budget' : '') +
    '.\nReplies, timings, tokens and cost are untouched.' + (f.olderFiles ? '\n' + f.olderFiles + ' older trace file(s) were not scanned.' : '') +
    '\n---\n> cctrace view --full embeds every byte';
  const inner = '<span class="mi-l">Request bodies</span><span class="mi-r">' + n + ' folded' + (here.indexOf('/view/') === 0 ? ', load all' : '') + '</span>';
  return here.indexOf('/view/') === 0
    ? '<a class="mi" href="' + escapeHtml(here) + '?full=1" title="' + escapeHtml(tip) + '">' + inner + '</a>'
    : '<div class="mi mi-text" title="' + escapeHtml(tip) + '">' + inner + '</div>';
}
(function renderTrunc() {
  const t = META.truncated;
  const el = $id('trunc');
  if (!t || !el || META.folded || META.liveBodies === 'folded') return;
  const total = t.keptBytes + t.droppedBytes;
  const label = 'newest ' + fmtBytes(t.keptBytes) + ' of ' + fmtBytes(total);
  const here = (typeof location !== 'undefined' && location.pathname) || '';
  const onViewRoute = here.indexOf('/view/') === 0;
  const tip = 'Partial view\n' + t.droppedLines.toLocaleString() + ' older line' + (t.droppedLines === 1 ? ' is' : 's are') + ' not on this page' +
    (t.olderFiles ? ', and ' + t.olderFiles + ' older trace file' + (t.olderFiles > 1 ? 's were' : ' was') + ' not scanned' : '') + '.\n---\n' +
    (onViewRoute ? '> click loads everything; a very large page may hang the tab\n' : '') + '> cctrace view --full';
  el.innerHTML = onViewRoute
    ? '<a class="warn" href="' + escapeHtml(here) + '?full=1" data-tip="' + escapeHtml(tip) + '">' + label + '</a>'
    : '<span class="warn" data-tip="' + escapeHtml(tip) + '">' + label + '</span>';
})();

(function renderVer() {
  if (!META.version) return;
  let html = '<span class="ver-badge mono">v' + escapeHtml(META.version) + '</span>';
  if (META.latestVersion) {
    html += ' <a class="ver-upd" href="https://github.com/thevibeworks/cctrace/blob/main/CHANGELOG.md" target="_blank" rel="noopener"' +
      ' title="npm i -g @thevibeworks/cctrace@latest">v' + escapeHtml(META.latestVersion) + ' available</a>';
  }
  $id('ver').innerHTML = html;
})();

// ---- Other live runs on this machine ----
// The server exposes the registry at /api/instances (liveness-filtered).
const instEl = $id('inst');
function renderInstances(list) {
  const others = (list || []).filter(i => i && !i.self && i.port);
  if (!others.length) { instEl.innerHTML = ''; return; }
  let rows = '';
  for (const i of others) {
    // location.hostname, not localhost: this page may itself be viewed
    // through a forward. Pids are informational and namespace-local.
    const tip = (i.projectPath || i.project || '') + (i.sessionId ? '\nsession: ' + i.sessionId : '') +
      (i.pid ? '\ncctrace pid: ' + i.pid : '') + (i.agentPid ? '\nagent pid: ' + i.agentPid : '');
    rows += '<a class="mi" href="http://' + location.hostname + ':' + Number(i.port) + '/trace" title="' + escapeHtml(tip) + '">' +
      '<span class="live-dot"></span>' +
      '<span class="runid-mark">' + (CLIENT_ICONS[i.client || 'claude'] || '') + '</span>' +
      '<span class="mi-l">' + escapeHtml(promptLine(i.title || i.firstPrompt) || i.project || 'unknown project') + '</span>' +
      '<span class="mi-r">' + escapeHtml(i.project || '') + '</span></a>';
  }
  instEl.innerHTML = '<hr><h2>' + others.length + ' other live run' + (others.length === 1 ? '' : 's') + '</h2>' + rows;
}
function pollInstances() {
  fetch('/api/instances')
    .then(r => r.json())
    .then(renderInstances)
    .catch(() => {})
    .finally(() => setTimeout(pollInstances, 15000));
}
if (!IS_SNAPSHOT) pollInstances();
