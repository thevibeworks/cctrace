// The runs page: every live run and the finished ones, across all projects
// and containers sharing this data dir. Loaded as text by src/dashboard.ts,
// which prepends UI, ICONS, CLIENT_WIRE, clientLabel and promptLine.
//
// One list, one grouping: "live" is a state on the row, not a section. A
// group with a live run comes first, and the live run comes first in it.
//
// Values from the registry (prompts, titles, project names) are wire or user
// derived and hostile: every row is built through textContent. The only
// innerHTML is our own icon glyphs.

var GROUP_STEP = 20;
var groupBy = localStorage.getItem('cctrace-dash-group') || 'project';
if (['project', 'client', 'day'].indexOf(groupBy) < 0) groupBy = 'project';
var lastPast = null;
var lastLive = null;
var lastSelf = null;
var query = '';
var liveOnly = false;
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
function runTime(i) { return (i._live ? i.startedAt : (i.endedAt || i.startedAt)) || ''; }
function allRuns() {
  var out = [];
  var k;
  for (k = 0; k < (lastLive || []).length; k++) out.push(Object.assign(producedBy(lastLive[k]), { _live: true }));
  for (k = 0; k < (lastPast || []).length; k++) { lastPast[k]._live = false; out.push(lastPast[k]); }
  return out;
}
function matchesRun(i) {
  if (liveOnly && !i._live) return false;
  if (!query) return true;
  return [i.project, i.projectPath, i.client, clientLabel(i.client, CLIENT_WIRE), i.title, i.firstPrompt, i.sessionId]
    .join(' ').toLowerCase().indexOf(query) !== -1;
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
  return key;
}
function groupKey(i) {
  if (groupBy === 'client') return i.client || 'claude';
  if (groupBy === 'project') return i.projectPath || i.project || '(unknown)';
  return dayKey(runTime(i));
}
function groupLabel(i) {
  if (groupBy === 'client') return clientLabel(i.client, CLIENT_WIRE);
  if (groupBy === 'project') return projectName(i);
  return dayLabel(runTime(i));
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
var COLUMNS = [['', 'r-mark'], ['Shape', 'r-shape'], ['Run', 'r-title'], ['Project', 'r-proj'], ['Ran', 'r-num r-ran'], ['Requests', 'r-num r-req'],
  ['Tokens', 'r-num r-tok'], ['Cost', 'r-num r-cost'], ['Size', 'r-num r-size'], ['Ended', 'r-num r-when'], ['', 'r-act']];
function headRow() {
  var row = el('div', 'run run-head');
  for (var k = 0; k < COLUMNS.length; k++) row.appendChild(el('span', COLUMNS[k][1], COLUMNS[k][0]));
  return row;
}
function runRow(i) {
  var live = !!i._live;
  var openable = live || (i.traceExists !== false && i.id);
  var tracePath = i.traceCarrier || i.logFile;
  var row = el(openable ? 'a' : 'div', 'run' + (live ? ' is-live' : '') + (openable ? '' : ' gone'));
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
  var t0 = Date.parse(i.startedAt), t1 = live ? Date.now() : Date.parse(i.endedAt);
  cell('r-num r-ran', span(t1 - t0));
  var act = el('span', 'r-act');
  if (live) {
    // A live run has no totals yet; it has a place.
    var at = cell('r-live');
    at.appendChild(el('span', 'live-dot'));
    at.appendChild(document.createTextNode((isViewer(i) ? 'viewer' : 'live') + ' on '));
    at.appendChild(el('span', 'mono', ':' + i.port));
    if (i.self) at.appendChild(el('span', 'r-self', 'this server'));
    cell('r-num r-when', 'since ' + hm(i.startedAt).slice(6), hm(i.startedAt));
    // The sibling's TRACE view: its root would redirect back to a dashboard.
    row.href = 'http://' + location.hostname + ':' + Number(i.port) + '/trace';
    var asked = i.id ? stopping[i.id] : 0;
    if (asked) act.appendChild(el('span', 'pending', 'stopping\u2026'));
    if (i.id) act.appendChild(stopButton(i, asked && Date.now() - asked > FORCE_AFTER_MS));
    row.title = [name, projectParts(i).full, i.logFile, i.sessionId ? 'session ' + i.sessionId : '',
      i.pid ? 'cctrace pid ' + i.pid + (i.agentPid ? ', agent pid ' + i.agentPid : '') : ''].filter(Boolean).join('\n');
  } else {
    // Whatever the tombstone knows; an old one just shows less.
    cell('r-num r-req', i.pairs > 0 ? i.pairs.toLocaleString() : '', i.messages > 0 ? plural(i.messages, 'model call') : '');
    cell('r-num r-tok', tok((i.tokensIn || 0) + (i.tokensOut || 0)), (tok(i.tokensIn) || '0') + ' in, ' + (tok(i.tokensOut) || '0') + ' out');
    cell('r-num r-cost', i.costUsd > 0.005 ? '$' + i.costUsd.toFixed(2) : '');
    if (openable) cell('r-num r-size', bytes(i.traceBytes), /\.(zst|gz)$/.test(tracePath || '') ? 'on disk, compressed' : 'on disk');
    else cell('r-num r-size', 'trace gone', 'No file on this host carries this run\u2019s trace');
    cell('r-num r-when', hm(i.endedAt), 'started ' + hm(i.startedAt));
    if (openable) {
      row.href = '/view/' + encodeURIComponent(i.id);
      if (tracePath) act.appendChild(copyButton(tracePath));
    }
    row.title = [name, projectParts(i).full, tracePath, i.sessionId ? 'session ' + i.sessionId : ''].filter(Boolean).join('\n');
  }
  row.appendChild(act);
  return row;
}

function skeleton(box, n) {
  box.textContent = '';
  for (var k = 0; k < n; k++) box.appendChild(el('div', 'sk'));
}

function paintTotals() {
  var live = (lastLive || []).length, past = (lastPast || []).length;
  var bar = $id('totals');
  bar.textContent = live + ' live, ' + past.toLocaleString() + ' recorded';
  bar.title = 'Finished runs are kept in the registry for 30 days';
  $id('live-n').textContent = String(live);
}

function renderRuns() {
  var box = $id('runs');
  if (lastLive === null && lastPast === null) return skeleton(box, 16);
  paintTotals();
  var all = allRuns();
  markAmbiguous(all);
  box.textContent = '';
  box.className = 'list by-' + groupBy;
  if (!all.length) {
    box.appendChild(el('div', 'empty', selfStopped
      ? 'No live runs. This server stopped too.'
      : 'No runs recorded. Start one with: cctrace'));
    return;
  }
  var newest = function (a, b) { return String(runTime(b)).localeCompare(String(runTime(a))); };
  var liveFirst = function (a, b) { return !a._live !== !b._live ? (a._live ? -1 : 1) : newest(a, b); };
  var list = all.filter(matchesRun).sort(liveFirst);
  if (!list.length) {
    box.appendChild(el('div', 'empty', liveOnly && !query ? 'Nothing is live right now' : 'No runs match this filter'));
    return;
  }
  box.appendChild(headRow());
  // The sorted list decides the group order too: a group with a live run
  // comes first, then the group that was busy last.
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
    gh.appendChild(el('span', 'gn', plural(grp.items.length, 'run')));
    box.appendChild(gh);
    // Paging is per GROUP: one busy project must not spend the whole page.
    var cap = shown[grp.key] || GROUP_STEP;
    for (var m = 0; m < grp.items.length && m < cap; m++) box.appendChild(runRow(grp.items[m]));
    if (grp.items.length > cap) {
      var hidden = grp.items.length - cap;
      var more = el('button', 'more', hidden + ' more, show ' + Math.min(GROUP_STEP, hidden));
      more.dataset.key = grp.key;
      more.onclick = function (ev) {
        var k2 = ev.currentTarget.dataset.key;
        shown[k2] = (shown[k2] || GROUP_STEP) + GROUP_STEP;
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
window.addEventListener('hashchange', dashboardRoute);
dashboardRoute();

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
  if (e.key === 'Escape') { if (typing) e.target.blur(); closeMenus(); return; }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === '/' && location.hash !== '#store') { $id('run-filter').focus(); e.preventDefault(); }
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
  shown = Object.create(null);
  renderRuns();
};
var liveChip = $id('live-only');
liveChip.onclick = function () {
  liveOnly = !liveOnly;
  liveChip.setAttribute('aria-pressed', String(liveOnly));
  shown = Object.create(null);
  renderRuns();
};
var grp = $id('grp');
function paintGrp() {
  var bs = grp.querySelectorAll('button');
  for (var k = 0; k < bs.length; k++) bs[k].setAttribute('aria-pressed', String(bs[k].dataset.g === groupBy));
}
grp.onclick = function (ev) {
  var g = ev.target && ev.target.dataset && ev.target.dataset.g;
  if (!g) return;
  groupBy = g;
  localStorage.setItem('cctrace-dash-group', g);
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
