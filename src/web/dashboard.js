// The runs page: every live run and the finished ones, across all projects
// and containers sharing this data dir. Loaded as text by src/dashboard.ts,
// which prepends UI, ICONS, CLIENT_WIRE, clientLabel and promptLine.
//
// One list, newest first. "live" is a state on the row, not a section: a live
// run is the newest thing there is. What narrows the list (words, live, a
// workspace, an account) is always in view, says how many runs are behind it,
// and is in the URL (docs/design/filtering.md).
//
// Values from the registry (prompts, titles, project names) are wire or user
// derived and hostile: every row is built through textContent. The only
// innerHTML is our own icon glyphs.

var GROUP_STEP = { day: 60, project: 20, client: 20 };
// A new key: before 0.58 the list opened by project, and a stored "project"
// may only mean that nobody had chosen.
var groupBy = localStorage.getItem('cctrace-dash-order') || 'day';
if (['project', 'client', 'day'].indexOf(groupBy) < 0) groupBy = 'day';
var lastPast = null;
var lastLive = null;
var lastSelf = null;
var query = '';
var liveOnly = false;
var picked = { ws: [], acct: [] };   // workspace names, account names
// Keyed by group key / project dir, both of which are user paths: plain
// objects would let one named __proto__ write nowhere.
var shown = Object.create(null);   // group key -> rows that group is showing
var stopping = {};     // run id -> when we asked it to stop
var selfStopped = false;
var FORCE_AFTER_MS = 8000;

function $id(id) { return document.getElementById(id); }
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function hm(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d)) return '';
  var p = function (n) { return n < 10 ? '0' + n : '' + n; };
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function bytes(n) {
  if (!(n > 0)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function tok(n) {
  if (!(n > 0)) return '';
  if (n < 1000) return '' + n;
  if (n < 1000000) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k';
  return (n / 1000000).toFixed(1) + 'm';
}
function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }

function span(ms) {
  var m = Math.round(ms / 60000);
  if (!(ms > 0)) return '';
  if (m < 1) return Math.max(1, Math.round(ms / 1000)) + 's';
  if (m < 60) return m + 'm';
  if (m < 1440) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  return Math.floor(m / 1440) + 'd ' + Math.floor((m % 1440) / 60) + 'h';
}

// ---- run identity ----
// The title is what the run was ABOUT: its session title, else the human's
// first prompt. The project is its directory's name; the path is the
// tooltip, and only a name that collides on this page grows its parent.
var ambiguous = {};
function projectParts(i) {
  var full = String(i.projectPath || '');
  var segs = full.split('/').filter(Boolean);
  var base = segs.length ? segs[segs.length - 1] : String(i.project || '(unknown)');
  return { base: base, parent: segs.length > 1 ? segs[segs.length - 2] : '', full: full || base };
}
function markAmbiguous(list) {
  var byBase = {};
  ambiguous = {};
  for (var k = 0; k < list.length; k++) {
    var p = projectParts(list[k]);
    if (!byBase[p.base]) byBase[p.base] = {};
    byBase[p.base][p.full] = 1;
  }
  for (var base in byBase) {
    if (Object.keys(byBase[base]).length > 1) ambiguous[base] = 1;
  }
}
function projectName(i) {
  var p = projectParts(i);
  return ambiguous[p.base] && p.parent ? p.parent + '/' + p.base : p.base;
}
function clientMark(name) {
  var m = el('span', 'runid-mark');
  var ico = ICONS[name || 'claude'];
  if (ico) m.innerHTML = ico;   // our own asset (src/icons.ts), never wire data
  m.title = clientLabel(name, CLIENT_WIRE);
  return m;
}
// A view server's registry entry knows WHICH trace it serves, not what was
// said in it. The tombstone of the run that produced that trace knows both,
// so join on the trace path: the recorded name, or the resolved carrier.
function producedBy(i) {
  var runs = lastPast || [];
  var file = i.logFile || '';
  for (var k = 0; file && k < runs.length; k++) {
    if (runs[k].logFile === file || runs[k].traceCarrier === file) {
      return Object.assign({}, i, {
        title: i.title || runs[k].title,
        firstPrompt: i.firstPrompt || runs[k].firstPrompt,
        sessionId: i.sessionId || runs[k].sessionId
      });
    }
  }
  return i;
}
function runTitle(i) { return promptLine(i.title || i.firstPrompt); }
function traceName(i) { return i.logFile ? String(i.logFile).split('/').pop() : ''; }

// ---- the list ----
function isViewer(i) { return i.mode === 'view' || i.mode === 'tail'; }
// A live run is happening now, whenever it began.
function runTime(i) { return i._live ? '9' + (i.startedAt || '') : (i.endedAt || i.startedAt || ''); }
function runDay(i) { return i._live ? new Date().toISOString() : runTime(i); }
function allRuns() {
  var out = [];
  var k;
  for (k = 0; k < (lastLive || []).length; k++) out.push(Object.assign(producedBy(lastLive[k]), { _live: true }));
  for (k = 0; k < (lastPast || []).length; k++) { lastPast[k]._live = false; out.push(lastPast[k]); }
  return out;
}
// Who paid for a run, the newest account first (src/account.ts).
function acctsOf(i) { return isViewer(i) ? [] : i.accounts || []; }
// Every filter on its own, so a chip can count what it would show under the
// others.
var FILTERS = {
  q: function (i) {
    return !query || [i.project, i.projectPath, i.client, clientLabel(i.client, CLIENT_WIRE), i.title, i.firstPrompt, i.sessionId, (i.sessions || []).join(' '), acctsOf(i).map(function (a) { return a.name + ' ' + a.email; }).join(' ')]
      .join(' ').toLowerCase().indexOf(query) !== -1;
  },
  live: function (i) { return !liveOnly || !!i._live; },
  ws: function (i) { return !picked.ws.length || picked.ws.indexOf(projectName(i)) !== -1; },
  acct: function (i) { return !picked.acct.length || acctsOf(i).some(function (a) { return picked.acct.indexOf(a.name) !== -1; }); }
};
function matchesRun(i, but) {
  for (var k in FILTERS) if (k !== but && !FILTERS[k](i)) return false;
  return true;
}
function filtering() { return !!(query || liveOnly || picked.ws.length || picked.acct.length); }
// One press shows only this; pressed again, everything. With a modifier it is
// added to what is chosen, or taken out.
function pick(kind, value, add) {
  var had = picked[kind].indexOf(value) !== -1;
  if (add) picked[kind] = had ? picked[kind].filter(function (v) { return v !== value; }) : picked[kind].concat(value);
  else picked[kind] = had && picked[kind].length === 1 ? [] : [value];
  filtersChanged();
}
function filtersChanged() {
  shown = Object.create(null);
  var q = new URLSearchParams();
  if (query) q.set('q', query);
  if (liveOnly) q.set('live', '1');
  picked.ws.forEach(function (v) { q.append('ws', v); });
  picked.acct.forEach(function (v) { q.append('acct', v); });
  var s = q.toString();
  history.replaceState(null, '', location.pathname + '#runs' + (s ? '?' + s : ''));
  renderRuns();
}
function readFilters() {
  var at = location.hash.indexOf('?');
  if (location.hash.indexOf('#runs') !== 0) return;
  var q = new URLSearchParams(at < 0 ? '' : location.hash.slice(at + 1));
  query = (q.get('q') || '').toLowerCase();
  liveOnly = q.get('live') === '1';
  picked = { ws: q.getAll('ws'), acct: q.getAll('acct') };
  $id('run-filter').value = query;
}
function dayKey(iso) {
  var d = new Date(iso);
  if (!iso || isNaN(d)) return 'undated';
  var p = function (n) { return n < 10 ? '0' + n : '' + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function dayLabel(iso) {
  var key = dayKey(iso);
  if (key === 'undated') return 'undated';
  var now = new Date();
  if (key === dayKey(now.toISOString())) return 'Today';
  if (key === dayKey(new Date(now.getTime() - 86400000).toISOString())) return 'Yesterday';
  return new Date(iso).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}
function groupKey(i) {
  if (groupBy === 'client') return i.client || 'claude';
  if (groupBy === 'project') return i.projectPath || i.project || '(unknown)';
  return dayKey(runDay(i));
}
function groupLabel(i) {
  if (groupBy === 'client') return clientLabel(i.client, CLIENT_WIRE);
  if (groupBy === 'project') return projectName(i);
  return dayLabel(runDay(i));
}

// Two-step, because the graceful path still ENDS somebody's session: the
// first click arms, the second sends. Arming decays after 5s.
function stopButton(i, force) {
  var viewer = isViewer(i);
  var b = el('button', 'btn act' + (force ? ' err' : ''), force ? 'force' : 'stop');
  b.title = force
    ? 'SIGKILL the traced client, for when a stop did not land'
    : viewer
      ? 'Close this viewer; nothing is captured here'
      : 'End this traced session: the client exits, then cctrace flushes, prints its receipt and seals the trace';
  var armed = false, timer = null;
  var disarm = function () { armed = false; b.className = 'btn act' + (force ? ' err' : ''); b.textContent = force ? 'force' : 'stop'; };
  b.onclick = function (ev) {
    ev.preventDefault(); ev.stopPropagation();
    if (!armed) {
      armed = true;
      b.className = 'btn act arm';
      b.textContent = force ? 'kill it?' : viewer ? 'close?' : 'end session?';
      timer = setTimeout(disarm, 5000);
      return;
    }
    clearTimeout(timer);
    armed = false;
    b.disabled = true;
    b.className = 'btn act';
    b.textContent = 'sending\u2026';
    fetch('/api/instances/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: i.id, force: !!force })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; });
    }).then(function (res) {
      if (!res.ok) {
        b.disabled = false;
        b.className = 'btn act err';
        b.textContent = 'refused';
        b.title = res.j.error || res.j.detail || 'the run did not accept the stop';
        return;
      }
      stopping[i.id] = Date.now();
      if (i.self) selfStopped = true;
      refresh();
    }).catch(function (e) {
      b.disabled = false;
      b.className = 'btn act err';
      b.textContent = 'failed';
      b.title = String(e);
    });
  };
  return b;
}

function copyButton(path) {
  var cp = el('button', 'icon-btn cp');
  cp.innerHTML = UI.copy;
  cp.setAttribute('aria-label', 'Copy view command');
  cp.title = 'Copy: cctrace view ' + path;
  cp.onclick = function (ev) {
    ev.preventDefault(); ev.stopPropagation();
    navigator.clipboard.writeText('cctrace view ' + path).then(function () {
      cp.innerHTML = UI.check; cp.className = 'icon-btn cp copied';
      setTimeout(function () { cp.innerHTML = UI.copy; cp.className = 'icon-btn cp'; }, 1200);
    }).catch(function () { cp.title = 'Could not copy view command'; });
  };
  return cp;
}

// One grid for the header and every row, so a column is a column. The
// project column goes when the group already says it.
var COLUMNS = [['', 'r-mark'], ['Shape', 'r-shape'], ['Run', 'r-title'], ['Workspace', 'r-proj'], ['Account', 'r-acct'], ['Ran', 'r-num r-ran'], ['Requests', 'r-num r-req'],
  ['Tokens', 'r-num r-tok'], ['Cost', 'r-num r-cost'], ['Size', 'r-num r-size'], ['Last', 'r-num r-when'], ['', 'r-act']];
function headRow() {
  var row = el('div', 'run run-head');
  for (var k = 0; k < COLUMNS.length; k++) row.appendChild(el('span', COLUMNS[k][1], COLUMNS[k][0]));
  return row;
}
function runRow(i) {
  var live = !!i._live;
  var openable = live || (i.traceExists !== false && i.id);
  var tracePath = i.traceCarrier || i.logFile;
  var row = el(openable ? 'a' : 'div', 'run' + (live && !isViewer(i) ? ' is-live' : '') + (openable ? '' : ' gone'));
  var cell = function (cls, text, tip) {
    var c = el('span', cls, text);
    if (tip) c.title = tip;
    row.appendChild(c);
    return c;
  };
  row.appendChild(clientMark(i.client)).className = 'runid-mark r-mark';
  // Digits and 'u' in, geometry out: the one cell that is markup. Never
  // measured is a hollow cell; measured and empty (no model call) is blank.
  cell('r-shape').innerHTML = isViewer(i) || i.shape === '' ? '' : shapeSvg(i.shape || '');
  var name = runTitle(i);
  cell('r-title' + (name ? '' : ' r-none'), name || traceName(i) || 'No prompt recorded');
  cell('r-proj', projectName(i), projectParts(i).full);
  var paid = acctsOf(i);
  var acct = cell('r-acct', paid.length ? paid[0].name + (paid.length > 1 ? ' +' + (paid.length - 1) : '') : '');
  if (paid.length > 1) acct.title = 'Accounts\t' + paid.length + paid.map(function (a) { return '\n' + a.name + ': $' + a.costUsd.toFixed(2); }).join('');
  var t0 = Date.parse(i.startedAt), t1 = live ? Date.now() : Date.parse(i.endedAt);
  cell('r-num r-ran', span(t1 - t0));
  // Whatever the registry knows. A run recorded before 0.58 has its totals
  // only once it has ended.
  cell('r-num r-req', i.pairs > 0 ? i.pairs.toLocaleString() : '', i.messages > 0 ? plural(i.messages, 'model call') : '');
  cell('r-num r-tok', tok((i.tokensIn || 0) + (i.tokensOut || 0)), i.tokensIn ? 'Tokens\nprompt: ' + tok(i.tokensIn) + '\noutput: ' + (tok(i.tokensOut) || '0') : '');
  cell('r-num r-cost', i.costUsd > 0.005 ? '$' + i.costUsd.toFixed(2) : '');
  var act = el('span', 'r-act');
  var facts = [name || traceName(i), '---', 'path: ' + projectParts(i).full];
  if (i.sessionId) facts.push('session: ' + String(i.sessionId).slice(0, 8));
  if (live) {
    cell('r-num r-size', '');
    var at = cell('r-num r-when r-live');
    at.appendChild(el('span', 'live-dot'));
    at.appendChild(document.createTextNode((isViewer(i) ? 'viewer' : 'live') + ' :' + i.port));
    // The sibling's TRACE view: its root would redirect back to a dashboard.
    row.href = 'http://' + location.hostname + ':' + Number(i.port) + '/trace';
    var asked = i.id ? stopping[i.id] : 0;
    if (asked) act.appendChild(el('span', 'pending', 'stopping\u2026'));
    if (i.id) act.appendChild(stopButton(i, asked && Date.now() - asked > FORCE_AFTER_MS));
    facts.push('since: ' + hm(i.startedAt), 'port: ' + i.port + (i.self ? '\tthis page' : ''), 'cctrace: ' + (i.version || 'before 0.58'));
  } else {
    if (openable) cell('r-num r-size', bytes(i.traceBytes));
    else cell('r-num r-size', 'gone', 'No trace file on this host');
    cell('r-num r-when', groupBy === 'day' ? hm(i.endedAt).slice(6) : hm(i.endedAt));
    facts.push('ran: ' + hm(i.startedAt) + '\tto ' + hm(i.endedAt).slice(6));
    if (openable) {
      row.href = '/view/' + encodeURIComponent(i.id);
      if (tracePath) act.appendChild(copyButton(tracePath));
    }
  }
  row.title = facts.join('\n');
  row.appendChild(act);
  return row;
}

function skeleton(box, n) {
  box.textContent = '';
  for (var k = 0; k < n; k++) box.appendChild(el('div', 'sk'));
}

// ---- the filters ----
function chip(text, n, on, onpress, live) {
  var b = el('button', 'chip' + (n ? '' : ' none'));
  b.setAttribute('aria-pressed', String(!!on));
  if (live) b.appendChild(el('i', 'live-dot'));
  b.appendChild(document.createTextNode(text + ' '));
  b.appendChild(el('span', 'n', n.toLocaleString()));
  b.onclick = onpress;
  return b;
}
// The workspaces, in the order the list has them: the one that was busy last
// comes first. The number is how many runs a press would leave.
function paintPlaces(sorted) {
  var box = $id('places'), left = box.scrollLeft;
  var names = [], at = Object.create(null);
  sorted.forEach(function (i) {
    var name = projectName(i);
    if (!at[name]) { at[name] = { n: 0, live: 0, full: projectParts(i).full }; names.push(name); }
    if (i._live && !isViewer(i)) at[name].live++;
    if (matchesRun(i, 'ws')) at[name].n++;
  });
  box.textContent = '';
  var all = chip('All', sorted.filter(function (i) { return matchesRun(i, 'ws'); }).length, !picked.ws.length, function () { picked.ws = []; filtersChanged(); });
  all.className += ' strip-all';
  box.appendChild(all);
  names.forEach(function (name) {
    var c = chip(name, at[name].n, picked.ws.indexOf(name) !== -1, function (ev) { pick('ws', name, ev.metaKey || ev.ctrlKey || ev.shiftKey); }, at[name].live);
    c.title = at[name].full + (at[name].live ? '\nlive: ' + at[name].live : '') + '\n---\n> Ctrl or Cmd adds it';
    box.appendChild(c);
  });
  settleStrip(box, left);
}
// The accounts with what is left of each, off the newest reply any run of
// theirs got. A limit whose reset has passed is empty again.
function paintAccounts(sorted) {
  var box = $id('accts'), ids = [], by = Object.create(null);
  sorted.forEach(function (i) {
    acctsOf(i).forEach(function (s, n) {
      var a = by[s.id];
      if (!a) { a = by[s.id] = { name: s.name, email: s.email, plan: s.plan, live: 0, liveIn: [], quota: null, cost: 0, runs: 0 }; ids.push(s.id); }
      a.runs++;
      a.cost += s.costUsd;
      if (n) return; // the limits and "live" are the newest account's
      if (i._live) { a.live++; if (a.liveIn.indexOf(projectName(i)) === -1) a.liveIn.push(projectName(i)); }
      if (i.quota && (!a.quota || i.quota.at > a.quota.at)) a.quota = i.quota;
    });
  });
  box.textContent = '';
  ids.forEach(function (id) {
    var a = by[id], b = el('button', 'acc');
    b.setAttribute('aria-pressed', String(picked.acct.indexOf(a.name) !== -1));
    b.appendChild(el('b', '', a.name));
    var tip = [a.name + '\t$' + a.cost.toFixed(2)];
    if (a.email) tip.push(a.email);
    if (a.plan) tip.push('plan: ' + a.plan);
    ((a.quota && a.quota.limits) || []).forEach(function (l) {
      var pct = l.resetsAt && l.resetsAt < Date.now() ? 0 : l.pct;
      var m = el('span', 'lim' + (pct >= 90 ? ' full' : ''), l.k);
      var bar = el('i');
      bar.setAttribute('style', '--p:' + Math.min(100, pct) + '%');
      m.appendChild(bar);
      m.appendChild(document.createTextNode(pct + '%'));
      b.appendChild(m);
      tip.push(l.k + ' limit: ' + pct + '%' + (l.resetsAt > Date.now() ? '\tresets ' + hm(new Date(l.resetsAt).toISOString()) : ''));
    });
    tip.push('runs: ' + a.runs + (a.live ? '\t' + a.live + ' live' : ''));
    if (a.live) tip.push('live in: ' + a.liveIn.slice(0, 3).join(', ') + (a.liveIn.length > 3 ? ' +' + (a.liveIn.length - 3) : ''));
    b.title = tip.join('\n');
    b.onclick = function (ev) { pick('acct', a.name, ev.metaKey || ev.ctrlKey || ev.shiftKey); };
    box.appendChild(b);
  });
}
function paintFilters(sorted) {
  $id('live-n').textContent = String(sorted.filter(function (i) { return i._live && matchesRun(i, 'live'); }).length);
  $id('live-only').setAttribute('aria-pressed', String(liveOnly));
  $id('clear-filters').hidden = !filtering();
  paintPlaces(sorted);
  paintAccounts(sorted);
}

function renderRuns() {
  var box = $id('runs');
  if (lastLive === null && lastPast === null) return skeleton(box, 16);
  var all = allRuns();
  markAmbiguous(all);
  var newest = function (a, b) { return String(runTime(b)).localeCompare(String(runTime(a))); };
  all.sort(newest);
  paintFilters(all);
  box.textContent = '';
  box.className = 'list by-' + groupBy;
  if (!all.length) {
    box.appendChild(el('div', 'empty', selfStopped
      ? 'No live runs. This server stopped too.'
      : 'No runs recorded. Start one with: cctrace'));
    return;
  }
  var list = all.filter(function (i) { return matchesRun(i); });
  if (!list.length) {
    var none = el('div', 'empty', liveOnly && !query && !picked.ws.length && !picked.acct.length ? 'Nothing is live right now. ' : 'No run matches all of these filters. ');
    var clear = el('button', 'btn', 'clear them');
    clear.onclick = clearFilters;
    none.appendChild(clear);
    box.appendChild(none);
    return;
  }
  box.appendChild(headRow());
  // The sorted list decides the group order too: what was busy last leads.
  var groups = [], byKey = Object.create(null);
  for (var k = 0; k < list.length; k++) {
    var key = groupKey(list[k]);
    if (!byKey[key]) { byKey[key] = { key: key, label: groupLabel(list[k]), first: list[k], items: [] }; groups.push(byKey[key]); }
    byKey[key].items.push(list[k]);
  }
  for (var g = 0; g < groups.length; g++) {
    var grp = groups[g];
    var gh = el('h2', 'ghead');
    var gl = el('span', 'gl', grp.label);
    if (groupBy === 'project') gl.title = projectParts(grp.first).full;
    gh.appendChild(gl);
    var spent = grp.items.reduce(function (n, i) { return n + (i.costUsd || 0); }, 0);
    gh.appendChild(el('span', 'gn', plural(grp.items.length, 'run') + (spent > 0.005 ? ', $' + spent.toFixed(2) : '')));
    box.appendChild(gh);
    // Paging is per GROUP: one busy project must not spend the whole page.
    var step = GROUP_STEP[groupBy];
    var cap = shown[grp.key] || step;
    for (var m = 0; m < grp.items.length && m < cap; m++) box.appendChild(runRow(grp.items[m]));
    if (grp.items.length > cap) {
      var hidden = grp.items.length - cap;
      var more = el('button', 'more', hidden + ' more, show ' + Math.min(step, hidden));
      more.dataset.key = grp.key;
      more.onclick = function (ev) {
        var k2 = ev.currentTarget.dataset.key;
        shown[k2] = (shown[k2] || GROUP_STEP[groupBy]) + GROUP_STEP[groupBy];
        renderRuns();
      };
      box.appendChild(more);
    }
  }
}

// ---- the bar's identity: the run this server holds ----
// The same words in the same place as on the trace page, because Session,
// Context and Requests beside it open that run.
function renderSelf(me) {
  var who = $id('ctx');
  var facts = $id('who-facts');
  who.textContent = '';
  facts.textContent = '';
  if (!me || !(me.projectPath || me.project || me.logFile)) {
    who.appendChild(el('span', 'runid-title', 'All runs'));
    return;
  }
  me = producedBy(me);
  var viewer = isViewer(me);
  who.appendChild(clientMark(me.client));
  who.appendChild(el('span', 'runid-name', projectParts(me).base));
  who.appendChild(el('span', 'runid-sep', '/'));
  who.appendChild(el('span', 'runid-title', runTitle(me) || traceName(me) || 'waiting for the first request'));
  var st = $id('status');
  st.className = 'status ' + (viewer ? 'snapshot' : 'connected');
  st.textContent = viewer ? 'saved' : 'live';
  var fact = function (k, v) {
    if (!v) return;
    var r = el('div', 'mi mi-text');
    r.appendChild(el('span', 'mi-l', k));
    r.appendChild(el('span', 'mi-r mono', v)).title = v;
    facts.appendChild(r);
  };
  fact('Project', projectParts(me).full);
  fact('Session', me.sessionId ? String(me.sessionId).slice(0, 8) : '');
  fact('Trace', traceName(me));
  fact('Client', clientLabel(me.client, CLIENT_WIRE));
  fact('Port', me.port ? ':' + me.port : '');
}

// ---- store: the picture, and the job that changes it ---------------
//
// The page shows what /api/store measured (states, plan and totals) and,
// while an archive runs, that job's own output. It never estimates: the
// button triggers cctrace compress server-side and the numbers come back
// from a re-measure.
var STATE_ORDER = ['zst', 'live', 'gz', 'plain'];
var STATE_LABEL = { zst: 'archived', live: 'held by a live run', gz: 'legacy gz', plain: 'plain' };
var jobLogOpen = false;
var lastJobId = '';
var archiving = false;
var lastStore = null;
var openDirs = Object.create(null);

function stateSum(st) { return (st.plain || 0) + (st.zst || 0) + (st.gz || 0) + (st.live || 0); }
function stackBar(states, scale) {
  var bar = el('span', 'sbar');
  var total = scale || stateSum(states);
  for (var k = 0; k < STATE_ORDER.length; k++) {
    var s = STATE_ORDER[k], v = states[s] || 0;
    if (!v || total <= 0) continue;
    var seg = el('i', 's-' + s);
    seg.style.width = ((v / total) * 100).toFixed(3) + '%';
    seg.title = STATE_LABEL[s] + ': ' + bytes(v);
    bar.appendChild(seg);
  }
  return bar;
}
function legend(states) {
  var box = el('div', 'slegend');
  for (var k = 0; k < STATE_ORDER.length; k++) {
    var s = STATE_ORDER[k], v = states[s] || 0;
    if (!v) continue;
    var it = el('span', 'it');
    it.appendChild(el('i', 's-' + s));
    it.appendChild(document.createTextNode(STATE_LABEL[s]));
    it.appendChild(el('b', null, bytes(v)));
    box.appendChild(it);
  }
  return box;
}
function projectNameOf(dir) {
  var dirs = (lastStore && lastStore.dirs) || [];
  for (var k = 0; k < dirs.length; k++) {
    if (dirs[k].dir === dir) return (dirs[k].project || dir).split('/').pop() || dir;
  }
  return String(dir).split('/').pop();
}
function srow() {
  var r = el('div', 'srow');
  for (var k = 0; k < arguments.length; k++) if (arguments[k]) r.appendChild(arguments[k]);
  return r;
}
function since(ms) {
  var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}
function archiveRequest(body) {
  return fetch('/api/store/archive', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {})
  }).then(function (r) { return r.json().catch(function () { return {}; }); })
    .then(function (j) { if (j.job) renderStore(lastStore, j.job); pollStore(); });
}
// What a finished job did, from the store measured before and after — not
// from its log, whose last line is usually about the last dir it walked
// rather than the run as a whole.
function jobSummary(job) {
  if (job.state === 'running') return job.lines.length ? job.lines[job.lines.length - 1] : job.command;
  if (job.error) return job.error;
  if (!job.after) return job.command;
  var n = job.before.plain - job.after.plain;
  var saved = job.before.bytes - job.after.bytes;
  if (n <= 0) return 'Nothing to archive: the store was already at rest';
  return 'Archived ' + plural(n, 'trace') + ' \u00b7 ' +
    bytes(job.before.bytes) + ' to ' + bytes(job.after.bytes) + ' on disk' +
    (saved > 0 ? ' \u00b7 saved ' + bytes(saved) : '');
}
function jobRow(job) {
  var r = el('div', 'srow jobrow');
  r.appendChild(el('span', 'jstate ' + job.state, job.state));
  // A one-project job says whose project it is, in the name the chart uses
  // (the store key it archives under is not a name anybody reads).
  if (job.dir) r.appendChild(el('span', 'lead', projectNameOf(job.dir)));
  r.appendChild(el('span', 'fill', jobSummary(job)));
  if (job.state === 'running') {
    r.appendChild(el('span', 'jstat', since(job.startedAt)));
    var cancel = el('button', 'btn', 'cancel');
    cancel.title = 'Stop the archive between files; nothing half-written survives';
    cancel.onclick = function () { cancel.disabled = true; archiveRequest({ cancel: true }); };
    r.appendChild(cancel);
  } else if (job.endedAt) {
    r.appendChild(el('span', 'jstat', 'took ' + Math.max(1, Math.round((job.endedAt - job.startedAt) / 1000)) + 's'));
  }
  if (job.lines.length) {
    var tog = el('button', 'btn', jobLogOpen ? 'hide output' : 'output');
    tog.onclick = function () { jobLogOpen = !jobLogOpen; renderStore(lastStore, job); };
    r.appendChild(tog);
  }
  return r;
}
function fileRow(f) {
  var r = el('div', 'frow');
  r.appendChild(el('span', 'fname', f.name));
  var st = el('span', 'fstate');
  st.appendChild(el('i', 's-' + f.state));
  st.appendChild(document.createTextNode(STATE_LABEL[f.state] === 'held by a live run' ? 'live' : STATE_LABEL[f.state]));
  r.appendChild(st);
  r.appendChild(el('span', 'fbytes', bytes(f.bytes) || '0 B'));
  r.appendChild(el('span', 'fwhen', hm(new Date(f.mtimeMs).toISOString())));
  return r;
}
function projectRow(d, scale) {
  var wrap = el('div', 'prow');
  var head = el('div', 'phead');
  var open = !!openDirs[d.dir];
  var dirFiles = d.files || [];
  var tw = el('button', 'icon-btn tw');
  tw.innerHTML = UI.chevronRight;
  tw.setAttribute('aria-expanded', String(open));
  tw.setAttribute('aria-label', (open ? 'Hide' : 'Show') + ' files in ' + (d.project || d.dir));
  head.appendChild(tw);
  var name = el('span', 'pname', (d.project || d.dir).split('/').pop() || d.dir);
  name.title = (d.project || '(no project marker)') + '\n' + d.dir + '\n' + plural(d.traces, 'trace');
  head.appendChild(name);
  var states = d.states || {};
  var barWrap = el('span', 'sbar-wrap');
  barWrap.appendChild(stackBar(states, scale));
  head.appendChild(barWrap);
  head.appendChild(el('span', 'pbytes', bytes(d.bytes) || '0 B'));
  var work = (states.plain || 0) + (states.gz || 0);
  if (work > 0 && !archiving) {
    var go = el('button', 'btn', 'archive');
    go.title = 'Runs cctrace compress --dir ' + d.dir + ' --yes: ' + bytes(work) + ' of this project goes to .zst';
    go.onclick = function (ev) {
      ev.stopPropagation();
      go.disabled = true; go.textContent = 'starting\u2026';
      archiveRequest({ dir: d.dir });
    };
    head.appendChild(go);
  } else {
    head.appendChild(el('span'));
  }
  var files = el('div', 'pfiles');
  files.hidden = !open;
  var toggle = function () {
    openDirs[d.dir] = !openDirs[d.dir];
    files.hidden = !openDirs[d.dir];
    tw.setAttribute('aria-expanded', String(!!openDirs[d.dir]));
  };
  tw.onclick = function (ev) { ev.stopPropagation(); toggle(); };
  head.onclick = toggle;
  for (var k = 0; k < dirFiles.length; k++) files.appendChild(fileRow(dirFiles[k]));
  if (!dirFiles.length) files.appendChild(el('div', 'empty', 'No trace files'));
  else if (d.moreFiles > 0) files.appendChild(el('div', 'empty', plural(d.moreFiles, 'smaller file') + ' not listed'));
  wrap.appendChild(head);
  wrap.appendChild(files);
  return wrap;
}

function renderStore(s, job) {
  var overview = document.getElementById('store-overview');
  var projects = document.getElementById('store-projects');
  var plan = document.getElementById('store-plan');
  if (s === undefined) return skeleton(overview, 3);
  lastStore = s;
  overview.textContent = '';
  projects.textContent = '';
  plan.textContent = '';
  document.getElementById('store-root').textContent = s ? s.root : '';
  document.getElementById('store-projn').textContent = s ? plural(s.projects, 'project') : '';
  if (!s) { overview.appendChild(el('div', 'empty', 'No store on this server')); return; }
  job = job !== undefined ? job : s.job;
  archiving = !!(job && job.state === 'running');

  // (1) the whole store in one line and one bar
  overview.appendChild(srow(
    el('span', 'lead', bytes(s.bytes) || '0 B'),
    el('span', 'fill', plural(s.traces, 'trace') + ' across ' + plural(s.projects, 'project'))
  ));
  var bar = el('div', 'barrow');
  bar.appendChild(stackBar(s.states || {}));
  overview.appendChild(bar);
  overview.appendChild(legend(s.states || {}));

  // (2) where the weight is, biggest project first
  var scale = 0;
  for (var k = 0; k < s.dirs.length; k++) scale = Math.max(scale, s.dirs[k].bytes);
  scale = Math.max(scale, s.rest ? s.rest.bytes : 0);
  for (var d = 0; d < s.dirs.length; d++) projects.appendChild(projectRow(s.dirs[d], scale));
  if (s.rest && s.rest.projects > 0) {
    var rest = el('div', 'prow');
    var rhead = el('div', 'phead');
    rhead.appendChild(el('span'));
    rhead.appendChild(el('span', 'pname', plural(s.rest.projects, 'smaller project')));
    var rw = el('span', 'sbar-wrap');
    rw.appendChild(stackBar(s.rest.states, scale));
    rhead.appendChild(rw);
    rhead.appendChild(el('span', 'pbytes', bytes(s.rest.bytes) || '0 B'));
    rhead.appendChild(el('span'));
    rest.appendChild(rhead);
    projects.appendChild(rest);
  }
  if (!s.dirs.length) projects.appendChild(el('div', 'empty', 'No traces in the store yet'));

  // (3) the plan, and the one button that runs it
  // A live run's trace is NOT work: it can't be archived while it's being
  // written, so it never justifies the button — it only explains a number.
  var held = s.liveHeld > 0 ? plural(s.liveHeld, 'trace') + ' held by a live run' : '';
  var pending = [];
  if (s.plain > 0) pending.push(plural(s.plain, 'plain trace') + ' \u00b7 ' + bytes(s.plainBytes));
  if (s.upgrades > 0) pending.push(s.upgrades + ' legacy .gz to re-encode');
  if (s.staleSeals > 0) pending.push(plural(s.staleSeals, 'interrupted exit seal'));
  if (held) pending.push(held);

  if (s.plain > 0 || s.upgrades > 0 || s.staleSeals > 0) {
    var r = srow(el('span', 'lead', 'Not archived'), el('span', 'fill', pending.join(' \u00b7 ')));
    if (!archiving) {
      var goAll = el('button', 'btn go', 'Archive now');
      goAll.title = 'Runs cctrace compress --all --yes: zstd at rest (40-90x), each archive verified before its original is removed';
      goAll.onclick = function () { goAll.disabled = true; goAll.textContent = 'starting\u2026'; archiveRequest({}); };
      r.appendChild(goAll);
    }
    plan.appendChild(r);
  } else {
    plan.appendChild(srow(
      el('span', 'lead', 'At rest'),
      el('span', 'fill', 'Every trace is archived as .zst' + (held ? ' \u00b7 ' + held : ''))
    ));
  }

  if (job) {
    if (job.id !== lastJobId) { lastJobId = job.id; jobLogOpen = job.state === 'running'; }
    plan.appendChild(jobRow(job));
    if (jobLogOpen && job.lines.length) {
      var pre = el('pre', 'joblog', (job.dropped ? '\u2026 ' + job.dropped + ' earlier line(s) dropped\n' : '') + job.lines.join('\n'));
      plan.appendChild(pre);
      pre.scrollTop = pre.scrollHeight;
    }
    if (job.error) plan.appendChild(srow(el('span', 'lead err', 'Error'), el('span', 'fill', job.error)));
  }
}
var storeTimer = null;
function pollStore() {
  clearTimeout(storeTimer);
  fetch('/api/store').then(function (r) { return r.ok ? r.json() : null; })
    .then(function (s) { renderStore(s); })
    .catch(function () { /* keep the last picture */ })
    .then(function () {
      // A running job is worth watching closely; an idle store is not.
      storeTimer = setTimeout(pollStore, archiving ? 2000 : 15000);
    });
}

// ---- routing, menus, refresh ----
function dashboardRoute() {
  var storage = location.hash === '#store';
  $id('runs-section').hidden = $id('runs-toolbar').hidden = storage;
  $id('store-section').hidden = !storage;
  $id('page-title').textContent = storage ? 'Storage' : 'Runs';
  document.title = (storage ? 'Storage' : 'Runs') + ' \u00b7 cctrace';
  [['tab-runs', !storage], ['tab-store', storage]].forEach(function (x) {
    var a = $id(x[0]);
    a.classList.toggle('active', x[1]);
    if (x[1]) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}
window.addEventListener('hashchange', function () { dashboardRoute(); readFilters(); renderRuns(); });
dashboardRoute();
readFilters();
wireStrip($id('places'));

var MENUS = [[$id('who-btn'), $id('who-menu')], [$id('actions-toggle'), $id('act-menu')]];
function closeMenus(but) {
  MENUS.forEach(function (m) {
    if (m[1] === but) return;
    m[1].classList.remove('open');
    m[0].setAttribute('aria-expanded', 'false');
  });
}
MENUS.forEach(function (m) {
  m[0].onclick = function () {
    closeMenus(m[1]);
    m[0].setAttribute('aria-expanded', String(m[1].classList.toggle('open')));
  };
});
document.addEventListener('click', function (e) {
  if (!e.target.closest || !e.target.closest('.menu, .who-btn, #actions-toggle')) closeMenus();
});
document.addEventListener('keydown', function (e) {
  var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '');
  if (e.key === 'Escape') {
    var open = MENUS.some(function (m) { return m[1].classList.contains('open'); });
    closeMenus();
    if (typing) e.target.blur();
    else if (!open && filtering()) clearFilters();
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/' && location.hash !== '#store') { $id('run-filter').focus(); e.preventDefault(); }
  if ((e.key === '[' || e.key === ']') && location.hash !== '#store') stepPlace(e.key === ']' ? 1 : -1);
  var dir = e.key === 'j' ? 1 : e.key === 'k' ? -1 : 0;
  if (dir) {
    var rows = Array.prototype.slice.call(document.querySelectorAll('a.run'));
    var next = rows[rows.indexOf(document.activeElement) + dir];
    if (next) next.focus();
  }
});

var themeButton = $id('theme-toggle');
function themePaint(pref) {
  if (pref === 'light' || pref === 'dark') document.documentElement.setAttribute('data-theme', pref);
  else document.documentElement.removeAttribute('data-theme');
  themeButton.innerHTML = '<span class="mi-l">Theme</span><span class="mi-r">' + (pref === 'light' || pref === 'dark' ? pref : 'system') + '</span>';
}
themePaint(localStorage.getItem('cctrace-theme') || 'system');
themeButton.onclick = function () {
  var order = ['system', 'light', 'dark'];
  var next = order[(order.indexOf(localStorage.getItem('cctrace-theme') || 'system') + 1) % 3];
  localStorage.setItem('cctrace-theme', next);
  themePaint(next);
};
$id('run-filter').oninput = function (ev) {
  query = ev.target.value.trim().toLowerCase();
  filtersChanged();
};
$id('live-only').onclick = function () { liveOnly = !liveOnly; filtersChanged(); };
function clearFilters() {
  query = ''; liveOnly = false; picked = { ws: [], acct: [] };
  $id('run-filter').value = '';
  filtersChanged();
}
$id('clear-filters').onclick = clearFilters;
// The next or previous workspace, from anywhere on the page.
function stepPlace(dir) {
  var names = Array.prototype.slice.call($id('places').querySelectorAll('.chip')).filter(function (c) { return !c.classList.contains('none'); });
  var at = names.findIndex(function (c) { return c.getAttribute('aria-pressed') === 'true'; });
  var next = names[at + dir];
  if (next) next.onclick({});
}
var grp = $id('grp');
function paintGrp() {
  var bs = grp.querySelectorAll('button');
  for (var k = 0; k < bs.length; k++) bs[k].setAttribute('aria-pressed', String(bs[k].dataset.g === groupBy));
}
grp.onclick = function (ev) {
  var g = ev.target && ev.target.dataset && ev.target.dataset.g;
  if (!g) return;
  groupBy = g;
  localStorage.setItem('cctrace-dash-order', g);
  paintGrp();
  shown = Object.create(null);
  renderRuns();
};
paintGrp();

function refresh() {
  var button = $id('refresh');
  if (button.disabled) return;
  button.disabled = true;
  function read(url) { return fetch(url).then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.json(); }); }
  // /api/self answers from memory: this server's own identity for the bar.
  // It must never fail the run listing, so it is optional.
  read('/api/self').then(function (me) { lastSelf = me; renderSelf(me); }, function () {});
  Promise.all([read('/api/instances'), read('/api/runs')]).then(function (data) {
    lastLive = data[0];
    lastPast = data[1];
    // A run that left the list has stopped: forget the pending mark.
    for (var id in stopping) {
      if (!lastLive.some(function (i) { return i.id === id; })) delete stopping[id];
    }
    // An armed "end session?" must not be repainted away under the pointer.
    if (!document.querySelector('.act.arm')) renderRuns();
    // The bar reads its own run out of the tombstones, so repaint it once
    // they are in hand: /api/self usually lands first.
    if (lastSelf) renderSelf(lastSelf);
    $id('note').hidden = true;
  }).catch(function () {
    // The server that served this page is gone: say so instead of quietly
    // showing a frozen picture (stopping THIS run does exactly that). The
    // last good picture stays on screen.
    var n = $id('note');
    n.textContent = selfStopped
      ? 'This server was stopped from here. Open the runs page from another live run.'
      : 'This server does not answer. Showing the last picture it sent.';
    n.hidden = false;
  }).finally(function () { button.disabled = false; });
}
$id('refresh').onclick = function () { refresh(); pollStore(); };
renderRuns();
renderStore(undefined);
refresh();
pollStore();
setInterval(refresh, 15000);
