const statusEl = document.getElementById('status');
const statsEl = document.getElementById('stats');
const pairsEl = document.getElementById('pairs');
const detailEl = document.getElementById('detail');
// The run id in the URL when this page came from /view/<run-id> — what
// a folded body's "load the original" fetch is addressed to. Empty on a
// live page or a file:// snapshot, where there is nothing to fetch from.
const VIEW_RUN = (function () {
  const path = (typeof location !== 'undefined' && location.pathname) || '';
  if (path.indexOf('/view/') !== 0) return '';
  const rest = path.slice(6);
  const cut = rest.indexOf('/');
  return decodeURIComponent(cut === -1 ? rest : rest.slice(0, cut));
})();
const threadsEl = document.getElementById('threads');
const convoEl = document.getElementById('convo');
const tailPill = document.getElementById('tail-pill');
const replayToggle = document.getElementById('replay-toggle');
const rpPlay = document.getElementById('rp-play');
const rpRestart = document.getElementById('rp-restart');
const rpExit = document.getElementById('rp-exit');
const rpLanes = document.getElementById('rp-lanes');
const rpBar = document.getElementById('replay-bar');
const rpGut = document.getElementById('rp-gut');
const rpScroll = document.getElementById('rp-scroll');
const rpTrack = document.getElementById('rp-lanes-track');
const rpBody = document.getElementById('rp-lanes-body');
const rpAxis = document.getElementById('rp-axis');
const rpRules = document.getElementById('rp-rules');
const rpBreaks = document.getElementById('rp-breaks');
const rpVeil = document.getElementById('rp-veil');
const rpHandle = document.getElementById('rp-handle');
const rpRead = document.getElementById('rp-read');
const rpTime = document.getElementById('rp-time');
const rpEnd = document.getElementById('rp-end');
const rpLive = document.getElementById('rp-live');
const rpSlice = document.getElementById('rp-slice');
const pulseEl = document.getElementById('pulse');
const rpSliceChip = document.getElementById('rp-slice-chip');
const filterEl = document.getElementById('filter');
const autoScrollBtn = document.getElementById('autoscroll');
const clearBtn = document.getElementById('clear');
const priorToggle = document.getElementById('prior-toggle');
const catsEl = document.getElementById('cats');
const themeToggle = document.getElementById('theme-toggle');
const tabRequests = document.getElementById('tab-requests');
const tabSession = document.getElementById('tab-session');
const tabContext = document.getElementById('tab-context');
const contextEl = document.getElementById('context-view');

const threadsToggle = document.getElementById('threads-toggle');
const threadJump = document.getElementById('thread-jump');
const sessionChips = document.getElementById('session-chips');
const threadParent = document.getElementById('thread-parent');
const focusToggle = document.getElementById('focus-toggle');
const narrowNavigation = () => !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches);
try { document.body.classList.toggle('threads-collapsed', localStorage.getItem('cctrace-threads-collapsed') === '1'); } catch (_) {}
function paintThreadsToggle() {
  const open = !document.body.classList.contains('session-focus') && (narrowNavigation()
    ? document.body.classList.contains('threads-mobile-open')
    : !document.body.classList.contains('threads-collapsed'));
  const label = (open ? 'Collapse' : 'Expand') + ' session navigation';
  threadsToggle.setAttribute('aria-expanded', String(open));
  threadsToggle.setAttribute('aria-label', label);
  threadsToggle.title = label;
  threadsToggle.dataset.tip = label;
}
function closeThreadDrawer() {
  document.body.classList.remove('threads-mobile-open');
  paintThreadsToggle();
}
function setSessionFocus(on) {
  document.body.classList.toggle('session-focus', on);
  focusToggle.setAttribute('aria-pressed', String(on));
  focusToggle.setAttribute('aria-label', on ? 'Exit session focus' : 'Focus session');
  focusToggle.title = on ? 'Exit session focus (Esc)' : 'Focus session';
  focusToggle.dataset.tip = focusToggle.title;
  focusToggle.innerHTML = on ? UI_ICONS.minimize : UI_ICONS.maximize;
  closeThreadDrawer();
}
focusToggle.onclick = () => setSessionFocus(!document.body.classList.contains('session-focus'));
threadsToggle.onclick = () => {
  const wasFocused = document.body.classList.contains('session-focus');
  if (wasFocused) setSessionFocus(false);
  if (narrowNavigation()) document.body.classList.toggle('threads-mobile-open');
  else {
    const collapsed = document.body.classList.toggle('threads-collapsed', !wasFocused && !document.body.classList.contains('threads-collapsed'));
    try { localStorage.setItem('cctrace-threads-collapsed', collapsed ? '1' : '0'); } catch (_) {}
  }
  paintThreadsToggle();
};
document.getElementById('threads-dismiss').onclick = closeThreadDrawer;
threadsEl.addEventListener('click', (e) => {
  if (e.target && e.target.closest && e.target.closest('a.thread-head, a.tbranch')) closeThreadDrawer();
});
threadJump.onchange = () => { closeThreadDrawer(); location.hash = threadHash(threadJump.value); };
if (window.matchMedia) window.matchMedia('(max-width: 760px)').addEventListener('change', closeThreadDrawer);
paintThreadsToggle();

// Dashboard link: only meaningful when a server answers /dashboard —
// a snapshot opened from disk (file://) has no routes to link to.
if (location.protocol === 'http:' || location.protocol === 'https:') {
  document.getElementById('dash-link').hidden = false;
}

// Theme toggle: system -> light -> dark -> system
const THEME_ICONS = { system: UI_ICONS.monitor, light: UI_ICONS.sun, dark: UI_ICONS.moon };
function getThemePref() { return localStorage.getItem('cctrace-theme') || 'system'; }
function applyTheme(pref) {
  if (pref === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', pref);
  themeToggle.innerHTML = THEME_ICONS[pref];
  themeToggle.setAttribute('aria-label', 'Theme: ' + pref);
  themeToggle.title = 'theme: ' + pref + '\n> click cycles system \u2192 light \u2192 dark';
}
themeToggle.onclick = function() {
  var order = ['system', 'light', 'dark'];
  var cur = getThemePref();
  var next = order[(order.indexOf(cur) + 1) % 3];
  localStorage.setItem('cctrace-theme', next);
  applyTheme(next);
};
applyTheme(getThemePref());

// ---- Mask toggle: blur identity for screen sharing ----
// Display-layer courtesy only (capture-time redaction is a separate
// thing, src/redact.ts): blur [data-mask] values (session id, project,
// credits); hover any one to reveal it deliberately.
const maskToggle = document.getElementById('mask-toggle');
const MASK_ICONS = { off: UI_ICONS.eye, on: UI_ICONS.eyeOff };
// What masks is a SET the user owns (right-click the eye): session id
// is excluded by default — it's a local uuid, not a credential, and a
// blurred header chip reads worse than it protects. The eye stays the
// master switch.
const MASK_KEYS = [
  { k: 'title', label: 'project & trace title' },
  { k: 'sid', label: 'session ids' },
  { k: 'usage', label: 'usage & credits' },
];
function maskKeySet() {
  try {
    const v = JSON.parse(localStorage.getItem('cctrace-mask-keys') || 'null');
    if (Array.isArray(v)) return v;
  } catch {}
  return ['title', 'usage']; // default: sid stays readable
}
function applyMask(on) {
  const keys = maskKeySet();
  document.body.classList.toggle('masked', on);
  for (const mk of MASK_KEYS) document.body.classList.toggle('mask-' + mk.k, on && keys.indexOf(mk.k) !== -1);
  maskToggle.innerHTML = on ? MASK_ICONS.on : MASK_ICONS.off;
  maskToggle.setAttribute('aria-label', on ? 'Unmask identity' : 'Mask identity');
  maskToggle.setAttribute('aria-pressed', String(on));
  maskToggle.title = on
    ? 'identity masked\nHover any blurred value to reveal it deliberately.\n---\n> click to unmask \u00b7 right-click to choose what blurs'
    : 'mask identity\nBlur identity values for screen sharing \u2014 project & trace title, usage & credits by default.\n---\n> click to mask \u00b7 right-click to choose what blurs';
}
maskToggle.onclick = function() {
  var on = !document.body.classList.contains('masked');
  localStorage.setItem('cctrace-mask', on ? '1' : '0');
  applyMask(on);
};
// Right-click: the category picker.
const maskMenu = document.createElement('div');
maskMenu.className = 'mask-menu';
if (document.body.appendChild) document.body.appendChild(maskMenu);
maskToggle.addEventListener('contextmenu', function(e) {
  e.preventDefault();
  const keys = maskKeySet();
  maskMenu.innerHTML = '<div class="mm-head">blur when masked:</div>' + MASK_KEYS.map(mk =>
    '<label><input type="checkbox" data-mk="' + mk.k + '"' + (keys.indexOf(mk.k) !== -1 ? ' checked' : '') + '>' + mk.label + '</label>').join('');
  maskMenu.classList.add('open');
  maskMenu.querySelectorAll('input[data-mk]').forEach(inp => {
    inp.onchange = function() {
      const set = maskKeySet().filter(k => k !== inp.dataset.mk);
      if (inp.checked) set.push(inp.dataset.mk);
      localStorage.setItem('cctrace-mask-keys', JSON.stringify(set));
      applyMask(document.body.classList.contains('masked'));
    };
  });
});
document.addEventListener('click', function() { maskMenu.classList.remove('open'); });
applyMask(localStorage.getItem('cctrace-mask') === '1');

// ---- Actions: the CLI's surface, runnable from the page ----
// Two sections, two contracts. Downloads stream from the server with
// the CLI's redaction rules. Housekeeping RUNS here: category purge
// rides the existing /api/purge (memory + file rewrite + broadcast),
// compact is plan → confirm → apply against /api/compact (applyCompact
// re-stats, so a live capture appending mid-flight is skipped, never
// torn). merge/compress stay terminal-only — they sweep the whole log
// dir, which is more than a page should reach for. Snapshots have no
// server; the button hides there.
const actionsToggle = document.getElementById('actions-toggle');
const actMenu = document.getElementById('act-menu');
if (IS_SNAPSHOT) {
  actionsToggle.style.display = 'none';
  // With actions gone and replay session-only, the trace group can sit
  // empty in the requests view — its hairline must not float alone.
  const tbTrace = document.getElementById('tb-trace');
  if (tbTrace) { tbTrace.style.borderLeft = 'none'; tbTrace.style.paddingLeft = '0'; }
}
else {
  const NOISE_CATS = ['telemetry', 'tokens', 'external'];
  function renderActMenu() {
    const counts = {};
    for (const c of NOISE_CATS) counts[c] = 0;
    for (const p of pairs) if (counts[p._cat] !== undefined) counts[p._cat]++;
    // Session dumps: one .jsonl (wire pairs, merge format) + one .md
    // (readable transcript) per session on the page, newest first.
    const dumpSids = [];
    const seenSid = {};
    for (let i = pairs.length - 1; i >= 0; i--) {
      const s = extractSessionId(pairs[i], CLIENT_WIRE);
      if (s && !seenSid[s]) { seenSid[s] = 1; dumpSids.push(s); }
    }
    actMenu.innerHTML =
      '<div class="am-head">download</div>' +
      '<a href="/api/snapshot.html">snapshot .html <span class="am-hint">whole page, offline</span></a>' +
      '<a href="/api/spec.json">wire spec .json <span class="am-hint">observed catalog</span></a>' +
      '<a href="/api/spec.md">wire spec .md</a>' +
      dumpSids.slice(0, 4).map(s =>
        '<a href="/api/session.jsonl?sid=' + encodeURIComponent(s) + '">session <span data-mask="sid">' + s.slice(0, 8) + '</span> .jsonl <span class="am-hint">wire pairs, merge format</span></a>' +
        '<a href="/api/session.md?sid=' + encodeURIComponent(s) + '">session <span data-mask="sid">' + s.slice(0, 8) + '</span> .md <span class="am-hint">readable transcript</span></a>').join('') +
      (dumpSids.length > 4 ? '<div class="am-head">+' + (dumpSids.length - 4) + ' more session' + (dumpSids.length - 4 === 1 ? '' : 's') + ' \u2014 terminal: cctrace merge</div>' : '') +
      '<a href="/dashboard">\u2302 instances dashboard <span class="am-hint">every live + recent run</span></a>' +
      '<div class="am-sep"></div>' +
      '<div class="am-head">housekeeping \u2014 runs on this trace</div>' +
      NOISE_CATS.map(c => counts[c]
        ? '<button data-purgecat="' + c + '">purge ' + c + ' <span class="am-hint">' + counts[c] + ' pairs, rewrites the file</span></button>'
        : '<button disabled>purge ' + c + ' <span class="am-hint">none</span></button>').join('') +
      '<button data-compact="plan">compact bodies <span class="am-hint">plan first \u2014 folds superseded request bodies</span></button>' +
      '<div class="am-sep"></div>' +
      '<div class="am-head">deeper (whole log dir): terminal \u2014 cctrace merge \u00b7 compress</div>';
    actMenu.querySelectorAll('button[data-purgecat]').forEach(btn => {
      btn.onclick = function(ev) {
        ev.stopPropagation();
        const cat = btn.dataset.purgecat;
        const ids = pairs.filter(p => p._cat === cat).map(p => p.id).filter(Boolean);
        if (!ids.length) return;
        if (!confirm('Purge ' + ids.length + ' ' + cat + ' request' + (ids.length === 1 ? '' : 's') + ' from the trace?\n\nThis deletes them from the page AND rewrites the .jsonl trace file(s). There is no undo.')) return;
        fetch('/api/purge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
          .then(r => r.json())
          .then(() => renderActMenu())
          .catch(() => { btn.querySelector('.am-hint').textContent = 'failed \u2014 see server log'; });
      };
    });
    const cbtn = actMenu.querySelector('button[data-compact]');
    if (cbtn) cbtn.onclick = function(ev) {
      ev.stopPropagation();
      const hint = cbtn.querySelector('.am-hint');
      if (cbtn.dataset.compact === 'plan') {
        hint.textContent = 'planning\u2026';
        fetch('/api/compact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .then(r => r.json())
          .then(plan => {
            if (!plan.stubbed && !plan.collapsed) { hint.textContent = 'nothing to fold'; return; }
            cbtn.dataset.compact = 'apply';
            hint.textContent = 'would fold ' + (plan.stubbed + plan.collapsed) + ' bodies in ' + plan.files + ' file(s), save ' + fmtBytes(plan.savedBytes) + ' \u2014 click again to apply';
          })
          .catch(() => { hint.textContent = 'failed \u2014 see server log'; });
      } else {
        hint.textContent = 'applying\u2026';
        fetch('/api/compact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"apply":true}' })
          .then(r => r.json())
          .then(res => {
            cbtn.dataset.compact = 'plan';
            hint.textContent = 'done: ' + res.rewritten + ' file(s) rewritten, saved ' + fmtBytes(res.savedBytes) + (res.skipped ? ', ' + res.skipped + ' skipped (changed mid-flight)' : '');
          })
          .catch(() => { hint.textContent = 'failed \u2014 see server log'; });
      }
    };
  }
  actionsToggle.onclick = function(e) {
    e.stopPropagation();
    if (!actMenu.classList.contains('open')) renderActMenu();
    const open = actMenu.classList.toggle('open');
    actionsToggle.setAttribute('aria-expanded', String(open));
  };
  actMenu.onclick = function(e) { e.stopPropagation(); };
  document.addEventListener('click', closeActions);
}
function closeActions() {
  actMenu.classList.remove('open');
  actionsToggle.setAttribute('aria-expanded', 'false');
}

// ---- Header context: traced client + project + current session id ----

const ctxEl = document.getElementById('ctx');

// The session Claude is in right now: newest live pair wins; prior-run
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

// The traced client (claude/codex/grok): newest labeled pair wins, the
// run meta is the fallback. Old traces carry no label — show nothing
// rather than guess.
function currentClient() {
  for (let i = pairs.length - 1; i >= 0; i--) {
    if (pairs[i].client) return pairs[i].client;
  }
  return META.client || '';
}

// Quiet monogram glyphs for the traced client — generic shapes drawn in
// currentColor (a spark, a hexagon, a slash), not vendor logos, so they
// read as identity hints without shouting brand.
// Shared per-client glyphs (src/icons.ts) — the same marks the
// dashboard rows use, so a client reads identically everywhere.

// ---- Header trace totals: what this whole trace adds up to ----
// requests · in/out tokens · est cost, live-updating; the hover carries
// the full breakdown (model calls, cache, thinking, failures, span).
// Call info + cost are memoized per pair (extractCallInfo parses SSE —
// too heavy to redo for every arriving pair times every pair).
function renderStats() {
  let calls = 0, inTok = 0, outTok = 0, cr = 0, cw = 0, think = 0, cost = 0, errs = 0;
  let t0 = Infinity, t1 = 0;
  // Distinct wire sessions on this page — the Sessions destination's
  // own count. Memoized per pair: this runs on every live arrival.
  const sids = new Set();
  for (const p of pairs) {
    if (p._sid === undefined) p._sid = extractSessionId(p, CLIENT_WIRE) || null;
    if (p._sid) sids.add(p._sid);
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
  // "in" is TOTAL input — uncached + cache read + cache written — the
  // same number the exit report and the dashboard call in; the tip
  // breaks it down. (Uncached alone read as "2.1k in, $5.62" nonsense.)
  const totalIn = inTok + cr + cw;
  let t = pairs.length + ' req';
  if (calls) {
    t += ' \u00b7 in ' + fmtCompact(totalIn) + ' \u00b7 out ' + fmtCompact(outTok);
    if (cost > 0) t += ' \u00b7 ' + fmtCost(cost);
  }
  if (traceBytes > 0) t += ' \u00b7 ' + fmtBytes(traceBytes);
  const tip = ['trace totals'];
  tip.push(pairs.length + ' requests \u00b7 ' + calls + ' model calls' + (errs ? ' \u00b7 ' + errs + ' failed' : ''));
  const diskBytes = META.traceDiskBytes || 0;
  if (traceBytes > 0) {
    tip.push('trace: ' + fmtBytes(traceBytes) + ' of .jsonl' +
      (diskBytes > 0 && diskBytes !== traceBytes ? ' \u00b7 ' + fmtBytes(diskBytes) + ' on disk (archived)' : IS_SNAPSHOT || IS_VIEW ? ' at export/serve time' : ', growing live') +
      ' \u2014 cctrace compact folds redundant bodies');
  }
  if (calls) {
    tip.push('input ' + totalIn.toLocaleString() + ' total \u2014 ' + inTok.toLocaleString() + ' uncached' +
      (cr || cw ? ' \u00b7 cache read ' + cr.toLocaleString() + ' \u00b7 written ' + cw.toLocaleString() : '') +
      ' \u00b7 output ' + outTok.toLocaleString() + (think ? ' \u00b7 thinking ' + think.toLocaleString() : ''));
    if (cost > 0) tip.push('est. cost ' + fmtCost(cost) + ' \u2014 sticker pricing over every model call');
  }
  if (t0 !== Infinity && t1 > t0) {
    tip.push('');
    tip.push(fmtDateTime(new Date(t0 * 1000)) + ' \u2013 ' + fmtTime(new Date(t1 * 1000)));
  }
  statsEl.textContent = t;
  statsEl.dataset.tip = tip.join('\n');
  // The rail's destination counts: what each place holds, in its own
  // unit — requests on the wire, model calls behind the conversation.
  setDestCount('dest-n-req', pairs.length);
  setDestCount('dest-n-sess', sids.size);
}
function setDestCount(id, n) {
  const el = document.getElementById(id);
  if (el) el.textContent = n > 0 ? fmtCompact(n) : '';
}

// The traced CLI's display NAME, from the wire table's label (src/clients).
// The human's first real prompt on this run — the trace's identity when
// no one has titled the session yet (the same value the registry
// stamps, from the same function). Memoized; rescans until found.
let runPromptText = '', runPromptScan = -1;
function runPrompt() {
  if (runPromptText || runPromptScan === pairs.length) return runPromptText;
  runPromptScan = pairs.length;
  for (const p of pairs) {
    if (p._cat !== 'messages') continue;
    let s = '';
    try { s = firstPromptOfPair(p); } catch (_) {}
    if (s) { runPromptText = s; return s; }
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

// ---- The run card: what am I looking at (item 2) ----
// The identity grammar, three lines: the client's mark beside the
// PROJECT name in the reading face with the client's label; then what
// this run IS — the session's title if it has one, else the human's
// first prompt; then the wire meta in faint mono, sid8 and the clock.
// The old card read "claude / agent-a3c2a57e6c9dc078c… / dc9d37ec /
// view": a lowercase word, a hash, another hash, and a mode.
let ctxKey = null;
function renderCtx() {
  const sid = currentSessionId();
  const client = currentClient();
  const label = clientLabel(client, CLIENT_WIRE);
  const name = META.sessionTitle || runPrompt();
  const started = runStartedAt();
  const key = client + '|' + sid + '|' + name + '|' + started;
  if (key === ctxKey) return;
  ctxKey = key;
  var t = '';
  if (label) t += label;
  if (META.project) { if (t) t += ' \u00b7 '; t += META.project; }
  if (sid) { if (t) t += ' \u00b7 '; t += sid.slice(0, 8); }
  if (META.sessionTitle) t = META.sessionTitle + (t ? ' \u00b7 ' + t : '');
  document.title = t ? 'CCTrace \u00b7 ' + t : (IS_READING ? 'CCTrace' : 'CCTrace live');
  // Line 1 — mark, project, client. The trace file's path is the click
  // target it always was: what you paste into "cctrace view".
  const rel = META.traceRelPath || META.traceFile || '';
  const idTip = 'run\n' +
    (META.project ? 'project: ' + (META.projectPath || META.project) + '\n' : '') +
    (label ? 'client: ' + label + '\n' : '') +
    (META.traceFile ? 'trace: ' + META.traceFile + '\n' : '') +
    (rel ? '---\n> click copies ' + rel : '');
  let html = '<span class="runid-top">' +
    (client ? '<span class="runid-mark">' + (CLIENT_ICONS[client] || '') + '</span>' : '') +
    '<span class="runid-name' + (rel ? ' ctx-copy' : '') + '" data-mask="title" title="' + escapeHtml(idTip) + '">' +
    escapeHtml(META.project || 'unknown project') + '</span>' +
    (label ? '<span class="runid-client">' + escapeHtml(label) + '</span>' : '') +
    '</span>';
  // Line 2 — what this run is. A generated title says so; otherwise the
  // human's own opening words, which are the honest stand-in.
  if (name) {
    const nameTip = (META.sessionTitle ? 'session title\n' : 'first prompt\n') +
      name.slice(0, 400) + (name.length > 400 ? '\u2026' : '') +
      (META.sessionTitle ? '\n---\ngenerated by cctrace title' : '\n---\nno generated title yet \u2014 cctrace title names a session');
    html += '<span class="runid-line" data-mask="title" title="' + escapeHtml(nameTip) + '">' + escapeHtml(name) + '</span>';
  }
  // Line 3 — the wire meta, faint and mono: the id you copy, the clock.
  let meta = '';
  if (sid) meta += '<button class="ctx-sess" data-mask="sid" title="session id&#10;' + escapeHtml(sid) + '&#10;---&#10;&gt; click copies it">' + escapeHtml(sid.slice(0, 8)) + '</button>';
  if (started) {
    if (meta) meta += '<span class="rc-sep">\u00b7</span>';
    meta += '<span class="rc-when" title="' + escapeHtml('started\n' + fmtDateTime(new Date(started * 1000))) + '">' +
      escapeHtml(fmtTime(new Date(started * 1000)).slice(0, 5)) + '</span>';
  }
  if (meta) html += '<span class="runid-meta">' + meta + '</span>';
  ctxEl.innerHTML = html;
  const btn = ctxEl.querySelector('.ctx-sess');
  if (btn) btn.onclick = function() {
    navigator.clipboard.writeText(sid).then(function() {
      btn.classList.add('copied');
      btn.textContent = 'copied';
      setTimeout(function() { btn.classList.remove('copied'); btn.textContent = sid.slice(0, 8); }, 1200);
    });
  };
  const proj = ctxEl.querySelector('.ctx-copy');
  if (proj) proj.onclick = function() {
    navigator.clipboard.writeText(META.traceRelPath || META.traceFile || '').then(function() {
      // color flash only — swapping the text would shift the header
      proj.classList.add('copied');
      setTimeout(function() { proj.classList.remove('copied'); }, 1200);
    });
  };
}

// ---- Version badge: static META, so rendered once, beside the brand ----
// Separate from the run-identity ctx (project · session): what cctrace
// version produced the page has nothing to do with which run it shows.
(function renderVer() {
  if (!META.version) return;
  // The version tip is a miniature release note: slogan first, then the
  // freshest features \u2014 refresh the list when cutting a release so it
  // reads like the CHANGELOG's top, not a museum plaque.
  const about = 'cctrace v' + META.version + '\n' +
    'X-ray vision for coding agents \u2014 every request, token, and dollar on the wire.\n' +
    'Traces Claude Code, Codex, Grok, Kimi, and opencode at the TLS layer, then rebuilds sessions, turns, costs, and cache behavior.\n' +
    '---\n' +
    'fresh off the wire:\n' +
    '\u00b7 the live status names the request in flight: its own model and effort, from the first call on\n' +
    '\u00b7 requested effort sits next to every model label, folded steps included\n' +
    '\u00b7 session stats live in the fixed heading, outside the scrolling conversation\n' +
    '\u00b7 a headless claude -p run reads as a conversation, not as subagents\n' +
    '---\n' +
    '> github.com/thevibeworks/cctrace';
  let html = '<span class="ver-badge" title="' + escapeHtml(about) + '">v' + escapeHtml(META.version) + '</span>';
  if (META.latestVersion) {
    html += '<a class="ver-upd" href="https://github.com/thevibeworks/cctrace/blob/main/CHANGELOG.md"' +
      ' target="_blank" rel="noopener"' +
      ' title="update available \u2014 v' + escapeHtml(META.latestVersion) + '\nnpm i -g @thevibeworks/cctrace@latest, or rerun cctrace and accept the prompt.\n> click for the changelog">' +
      'v' + escapeHtml(META.latestVersion) + ' available</a>';
  }
  document.getElementById('ver').innerHTML = html;
})();

// The truncation chip: this page is the newest slice of a BUDGETED
// read, and the header says so — a silent drop is data loss to the
// reader. On a /view/<run-id> route the chip is the escape hatch
// (?full=1); elsewhere it states the fact and names the CLI's --full.
(function renderTrunc() {
  const t = META.truncated;
  const el = document.getElementById('trunc');
  if (!el) return;
  // location.pathname is absent on a file:// snapshot's stub-ish
  // environments; both chips must state the fact everywhere.
  const here = (typeof location !== 'undefined' && location.pathname) || '';
  if (META.liveBodies === 'folded') {
    el.innerHTML = '<span class="ok" title="Full request bodies stay on disk. Open a folded request and load the original to inspect it. Use --live-bodies full to retain every body in the live view.">bodies on demand</span>';
    return;
  }
  if (META.folded) {
    // The folded page holds EVERY pair — what it put away is request
    // bodies a later request re-sent, plus whatever ran past the body
    // budget. Nothing is missing from the recording, so this chip is
    // not a warning; it is the reading of how the page was built.
    const f = META.folded;
    const bits = [];
    if (f.superseded) bits.push(f.superseded + ' superseded');
    if (f.budgeted) bits.push(f.budgeted + ' over budget');
    const tip = 'folded view\n' +
      'Every pair of this session is on the page. ' + (f.superseded + f.budgeted) +
      ' request bodies are stubs \u2014 ' + fmtBytes(f.foldedBytes) + ' of conversation a later ' +
      'request re-sent anyway' + (f.budgeted ? ', plus the oldest bodies past the page\u2019s budget' : '') + '.\n' +
      'Replies, timings, tokens and cost are untouched; a stub links to the request that kept the history' +
      (f.olderFiles ? '.\n' + f.olderFiles + ' older trace file' + (f.olderFiles > 1 ? 's were' : ' was') + ' not scanned' : '') + '.\n' +
      '---\n' +
      (here.indexOf('/view/') === 0 ? '> click embeds every byte unfolded \u2014 a very large page may hang the tab\n' : '') +
      '> the cctrace view command takes --full in the terminal';
    const label = 'folded \u00b7 ' + bits.join(' + ');
    el.innerHTML = here.indexOf('/view/') === 0
      ? '<a class="ok" href="' + escapeHtml(here) + '?full=1" data-tip="' + escapeHtml(tip) + '">' + label + '</a>'
      : '<span class="ok" data-tip="' + escapeHtml(tip) + '">' + label + '</span>';
    return;
  }
  if (!t) return;
  const total = t.keptBytes + t.droppedBytes;
  const label = 'newest ' + fmtBytes(t.keptBytes) + ' of ' + fmtBytes(total);
  const path = here;
  const onViewRoute = path.indexOf('/view/') === 0;
  const tip = 'partial view\n' +
    'This page holds the newest ' + fmtBytes(t.keptBytes) + ' of a ' + fmtBytes(total) + ' trace \u2014 ' +
    t.droppedLines.toLocaleString() + ' older line' + (t.droppedLines === 1 ? '' : 's') + ' are not on it' +
    (t.olderFiles ? ' (+' + t.olderFiles + ' older trace file' + (t.olderFiles > 1 ? 's' : '') + ' unscanned)' : '') + '.\n' +
    '---\n' +
    (onViewRoute ? '> click loads everything \u2014 a very large page may hang the tab\n' : '') +
    '> the cctrace view command takes --full in the terminal';
  el.innerHTML = onViewRoute
    ? '<a href="' + escapeHtml(path) + '?full=1" data-tip="' + escapeHtml(tip) + '">' + label + '</a>'
    : '<span data-tip="' + escapeHtml(tip) + '">' + label + '</span>';
})();

// ---- Instance switcher: other live cctrace runs on this machine ----
// The server exposes the registry at /api/instances (pid-liveness
// filtered). Only rendered when there is somewhere else to go.
const instEl = document.getElementById('inst');
function renderInstances(list) {
  const others = (list || []).filter(i => i && !i.self && i.port);
  if (!others.length) { instEl.innerHTML = ''; return; }
  const open = !!instEl.querySelector('.inst-menu.open');
  let rows = '';
  for (const i of others) {
    // location.hostname, not localhost: this page may itself be viewed
    // through a forward. The port is still the sibling's own bound port —
    // across container namespaces it may not be reachable as-is.
    // Pids are informational and namespace-local — shown in the tooltip
    // so you can find/kill the run in YOUR namespace, never for liveness.
    rows += '<a class="inst-row" href="http://' + location.hostname + ':' + Number(i.port) + '/trace"' +
      ' title="' + escapeHtml((i.projectPath || i.project || '') + (i.sessionId ? ' \u00b7 session ' + i.sessionId : '') +
        (i.pid ? ' \u00b7 cctrace pid ' + i.pid : '') + (i.agentPid ? ' \u00b7 agent pid ' + i.agentPid : '')) + '">' +
      '<span>' + escapeHtml((i.client ? i.client + ' \u00b7 ' : '') + (i.project || '?')) + '</span>' +
      (i.sessionId ? '<span class="inst-sess">' + escapeHtml(String(i.sessionId).slice(0, 8)) + '</span>' : '') +
      '<span class="inst-port">:' + Number(i.port) + '</span></a>';
  }
  instEl.innerHTML =
    '<button class="inst-btn" aria-label="Switch instance" title="other live cctrace runs on this machine\n> click to list & switch">\u21c4 ' + others.length + ' more</button>' +
    '<div class="inst-menu' + (open ? ' open' : '') + '">' + rows +
    '<a class="inst-row inst-dash" href="/dashboard" title="every live + recent run sharing this data dir \u2014 served by any instance"><span>\u2302 dashboard</span><span class="inst-port">all runs</span></a></div>';
  const btn = instEl.querySelector('.inst-btn');
  const menu = instEl.querySelector('.inst-menu');
  btn.onclick = (e) => { e.stopPropagation(); menu.classList.toggle('open'); };
}
document.addEventListener('click', () => {
  const menu = instEl.querySelector('.inst-menu.open');
  if (menu) menu.classList.remove('open');
});
function pollInstances() {
  fetch('/api/instances')
    .then(r => r.json())
    .then(renderInstances)
    .catch(() => {})
    .finally(() => setTimeout(pollInstances, 15000));
}
if (!IS_SNAPSHOT) pollInstances();
