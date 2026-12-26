// pairs whose response completed at or before the cursor are visible,
// everything after doesn't exist yet. Both panes rebuild from the
// visible subset via the normal buildSession path; playback is a
// setTimeout ladder over response-end boundaries with idle compression.
const replay = { active: false, cursor: 0, playing: false, speed: 1, timer: null, sliceA: null, sliceB: null, zoom: 1 };
// The full lanes are open or not; replay always opens them. The choice
// persists.
let rpFull = false;
try { rpFull = localStorage.getItem('cctrace-tape') === 'full'; } catch {}
rpBar.classList.toggle('rp-full', rpFull);
if (rpGut.addEventListener) rpGut.addEventListener('click', (e) => {
  if (!(e.target && e.target.closest && e.target.closest('.rp-clps'))) return;
  setTape(!rpFull);
});
function setTape(full) {
  rpFull = full;
  rpBar.classList.toggle('rp-full', rpFull);
  try { localStorage.setItem('cctrace-tape', rpFull ? 'full' : 'rest'); } catch {}
  renderReplayStrip(true); // the chevron redraws with the state
  rpQueueSyncRead();
}
const IDLE_CAP_MS = 2000;
const RP_ZOOM_MAX = 32;    // 1 = the whole axis fits the frame
const RP_AGENT_ROWS = 4;   // visible agent rows; deeper ones fold into "+k more"
const RP_IDLE_MS = 120000; // idle longer than this compresses on the axis
const RP_BREAK_PX = 28;    // ...to exactly this much track, hatched

// The slice: a selected range of the timeline (shift+drag on the track).
// While set, the session rebuilds from the window's pairs only and
// playback/stepping bound to it; the export artifact IS this window.
function sliceActive() { return replay.sliceA != null && replay.sliceB != null; }
function slicePairs(list) {
  return sliceActive() ? sliceWindow(list, replay.sliceA, replay.sliceB) : list;
}
function clearSlice() {
  replay.sliceA = null;
  replay.sliceB = null;
  refreshReplay();
  updateReplayHash();
}
// The window's edge pairs BY END TIME — the slice's durable address
// (the deep link and the export both name the window by these two ids,
// which survive cross-run merges where wall-clock offsets wouldn't).
function sliceBoundPairs(w) {
  let lo = null, hi = null;
  for (const p of w || []) {
    if (!p.id) continue;
    if (!lo || pairEndMs(p) < pairEndMs(lo)) lo = p;
    if (!hi || pairEndMs(p) > pairEndMs(hi)) hi = p;
  }
  return lo && hi ? { lo, hi } : null;
}

function enterReplay(cursor) {
  const span = replaySpan(pairs);
  if (!span) return;
  replay.active = true;
  // A reading page parks on the SELECTED thread's edge, not the tape's:
  // a merged capture used to enter hours past this session's last pair,
  // the whole strip behind one break column. A live page keeps the tape
  // end — entering replay there means tailing.
  replay.cursor = cursor != null ? cursor : tapeEnd();
  document.body.classList.add('replaying');
  replayToggle.setAttribute('aria-pressed', 'true');
  tailPill.classList.remove('show');
  if (view !== 'session') { location.hash = '#/session'; }
  renderReplayStrip(true);
  refreshReplay();
  updateReplayHash();
}

function exitReplay() {
  pausePlayback();
  replay.active = false;
  replayOriginal = null;
  if (replayLoad) replayLoad.controller.abort();
  replayLoad = null;
  replay.sliceA = null;
  replay.sliceB = null;
  replay.zoom = 1;
  document.body.classList.remove('replaying');
  replayToggle.setAttribute('aria-pressed', 'false');
  if (view === 'session') {
    showSession(sessionSelKey);
    if (!IS_READING) convoToBottom();
    if (sessionSelKey) history.replaceState(null, '', threadHash(sessionSelKey));
    renderReplayStrip(true);
  }
}

function pausePlayback() {
  replay.playing = false;
  if (replay.timer) { clearTimeout(replay.timer); replay.timer = null; }
  rpPlay.innerHTML = UI_ICONS.play;
}

function startPlayback() {
  const span = replaySpan(pairs);
  if (!span) return;
  if (!replay.active) enterReplay(span.t0);
  // Play at the end of the tape (or slice) restarts from its top.
  if (atPlayEnd() || !nextBoundary(replayEvents(slicePairs(pairs)), replay.cursor)) {
    replay.cursor = sliceActive() ? Math.min(replay.sliceA, replay.sliceB) - 1 : rpHome() - 1;
    refreshReplay();
  }
  replay.playing = true;
  rpPlay.innerHTML = UI_ICONS.pause;
  scheduleTick();
}

function atPlayEnd() { return IS_READING && !sliceActive() && replay.cursor >= tapeEnd(); }

function scheduleTick() {
  const tick = atPlayEnd() ? null : nextTick(replayEvents(slicePairs(pairs)), replay.cursor, replay.speed, IDLE_CAP_MS);
  if (!tick) {
    // The end of the tape. On a live page that is the live EDGE: park
    // there and the tail rule takes over. A reading page just pauses.
    if (!IS_READING && !sliceActive()) {
      const s = replaySpan(pairs);
      if (s && replay.cursor < s.t1) { replay.cursor = s.t1; refreshReplay(); }
    }
    pausePlayback();
    updateReplayHash();
    return;
  }
  replay.timer = setTimeout(function() {
    replay.cursor = tick.cursor;
    refreshReplay();
    if (replay.playing) scheduleTick();
  }, tick.delay);
}

function stepReplay(dir, turnsOnly) {
  const span = replaySpan(pairs);
  if (!span) return;
  if (!replay.active) enterReplay(dir > 0 ? span.t0 - 1 : span.t1);
  pausePlayback();
  // The turn stepper steps THIS conversation: ←/→ walk the selected
  // thread's own pairs, so a merged capture's other sessions never eat
  // a keypress (shift+arrow keeps every wire boundary).
  let src = slicePairs(pairs);
  if (turnsOnly) {
    const th = stageThread();
    if (th && th.pairIds && th.pairIds.length) {
      const ids = {};
      for (const id of th.pairIds) ids[id] = 1;
      const own = src.filter(p => ids[p.id]);
      if (own.length) src = own;
    }
  }
  const events = replayEvents(src);
  const b = dir > 0 ? nextBoundary(events, replay.cursor, turnsOnly) : prevBoundary(events, replay.cursor, turnsOnly);
  if (b) { replay.cursor = b.t; refreshReplay(); }
  updateReplayHash();
}

function seekReplay(cursor) {
  pausePlayback();
  // A slice bounds the cursor — scrubbing outside the window would
  // show an empty conversation and read as data loss.
  if (sliceActive()) {
    cursor = Math.max(Math.min(replay.sliceA, replay.sliceB),
      Math.min(cursor, Math.max(replay.sliceA, replay.sliceB)));
  }
  replay.cursor = cursor;
  refreshReplay();
}

// The end of the tape. On a live page that IS the live edge — the
// cursor parks there and tails from then on (the ws pair branch).
// Every caller (⏭, End, the live chip) lives inside the replay bar, so
// replay is always already active here.
function seekEnd() {
  // The end of the TAPE, not of the strip's axis: the axis is the
  // selected thread's own time now, and ⏭ still means "the live edge".
  const end = tapeEnd();
  if (!end) return;
  seekReplay(end);
  updateReplayHash();
}

// The top of THIS thread's tape: a merged capture's tape t0 can sit an
// hour inside another session — ⏮ / Home / play-from-the-end restart at
// the selected thread's own first pair, not there.
function rpHome() {
  const ex = threadExtent(laneData(), (stageThread() || {}).key || '');
  const span = replaySpan(pairs);
  return ex ? ex.t0 : (span ? span.t0 : 0);
}

// Where playing stops. A live run has an edge, which moves; a saved one has
// the end of this conversation, whatever others did after it.
function tapeEnd() {
  const span = replaySpan(pairs);
  const ex = span && IS_READING ? threadExtent(laneData(), (stageThread() || {}).key || '') : null;
  return ex ? Math.min(span.t1, ex.t1) : span ? span.t1 : 0;
}

function fmtClock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = (h > 0 && m < 10 ? '0' : '') + m;
  const ss = (sec < 10 ? '0' : '') + sec;
  return (h > 0 ? h + ':' + mm + ':' : mm + ':') + ss;
}

// ---- the trajectory strip (#rp-lanes) ----
// Lanes x wall-clock: the human's prompts, the model's requests, the
// tool/waiting gaps, the subagents stacked, the harness marks. Every
// position comes from ONE mapping (rpScale) — the handle, the veil, the
// ticks, the spans and the pointer handlers all read it, so nothing can
// drift off the axis.

// The LANES read the whole capture, never the cursored session:
// scrubbing must not redraw the trajectory being scrubbed over (the
// AXIS is the selected thread's — rpSpan). Cached on the capture's
// length + the slice (buildSession over a long trace is not a per-frame
// cost).
// The threads of the WHOLE capture (never the cursored subset): the
// strip draws the trajectory being scrubbed over, and the stage's
// chapters have to include the loops still AHEAD of the cursor.
let fullCache = { key: '', threads: [] };
function fullThreads() {
  const key = sessionRevision + (sliceActive() ? ':' + replay.sliceA + '-' + replay.sliceB : '');
  if (fullCache.key !== key) {
    fullCache = { key, threads: buildSession(slicePairs(pairs), CLIENT_WIRE).threads };
  }
  return fullCache.threads;
}
let laneCache = { key: '', lanes: null };
function laneData() {
  const key = pairs.length + (sliceActive() ? ':' + replay.sliceA + '-' + replay.sliceB : '');
  if (laneCache.key !== key) laneCache = { key, lanes: sessionLanes(fullThreads(), pairOf) };
  return laneCache.lanes;
}

// The strip's axis: the SELECTED thread's own extent — its spans, its
// points, and the children it spawned — not the whole capture. A 1h34m
// session inside a 10h38m capture used to sit in the left quarter with
// three quarters of the frame drawing nothing (replay-stage.md, rev 2.2).
// Stretched to cover a request still in flight when this thread is the
// one at the tape's edge, and always to cover the CURSOR: the playhead
// is on the strip by construction. Every stretch is a known time — never
// Date.now(), which would make a rendered page depend on when it is read.
// A busy set rides along: the time inside the axis that carries work, so
// the scale can compress the idle (timeScale).
function rpSpan() {
  const th = stageThread();
  const ex = threadExtent(laneData(), th ? th.key : '');
  const cap = replaySpan(pairs);
  let t0, t1, busy;
  if (ex) { t0 = ex.t0; t1 = ex.t1; busy = ex.busy; }
  else if (cap) { t0 = cap.t0; t1 = cap.t1; busy = [[t0, t1]]; }
  else return null;
  // Another session's in-flight request is not this thread's time.
  if (!ex || !cap || t1 >= cap.t1 - 0.5) {
    openStarts.forEach((st) => {
      const t = (st && st.ts ? st.ts : 0) * 1000;
      if (!t) return;
      if (t < t0) t0 = t;
      if (t > t1) t1 = t;
    });
  }
  // The cursor can sit outside the selected thread (it follows the tape's
  // edge). The axis takes it in as a POINT, so the stretch between the
  // thread's last activity and the playhead compresses like any other
  // idle instead of flattening the thread into a sliver.
  const c = replay.cursor;
  if (replay.active && isFinite(c) && (c < t0 || c > t1)) {
    busy = busy.concat([[c, c]]);
    if (c < t0) t0 = c; else t1 = c;
  }
  return { t0, t1: Math.max(t0, t1), busy };
}

// The strip's frame in CSS pixels (0 until it has been on screen once).
function rpFrameW() {
  return (rpScroll.getBoundingClientRect ? rpScroll.getBoundingClientRect().width : 0) || 0;
}
// ONE mapping from wall-clock to pixels for the whole strip: the spans,
// the ruler, the veil, the playhead, the slice and every pointer handler
// go through it. Idle longer than RP_IDLE_MS collapses to a fixed
// RP_BREAK_PX column, so a lunch break is 28px and the work is the strip.
// An unmeasured frame still scales proportionally (the zero-width retry
// re-renders); only the ruler and the span labels wait for a real width.
function rpScale(span) {
  const s = span || rpSpan();
  if (!s) return null;
  return timeScale(s.busy, s.t0, s.t1, (rpFrameW() || 1000) * replay.zoom, RP_IDLE_MS, RP_BREAK_PX);
}

// Reading depth is a function of zoom, not a toggle: shapes, then
// initials and marks, then names. CSS decides off data-depth.
function rpDepth() { return replay.zoom < 2 ? 'map' : (replay.zoom < 8 ? 'read' : 'full'); }

// ---- The tape at rest ----
// The same strip ccx draws over a session: an orange cell for each prompt,
// a cell for each step, as wide as it took and as tall as it touched the
// world. The clock and the lanes are what Replay needs, and one click away.
let tapeKey = '';
function tapeHeight(w, changed) {
  return w === 4 ? Math.min(60 + 10 * (32 - Math.clz32(Math.max(changed, 1))), 100) : w === 3 ? 48 : w === 2 ? 28 : 12;
}
function tapeHtml(t) {
  const a = threadAddr(t);
  const acts = {};
  for (const g of laneData().tools) if (g.pairId) acts[g.pairId] = g;
  let steps = 0;
  const html = a.loops.map((L) => {
    const mine = L.members.filter(v => a.vis[v] && a.vis[v].role === 'assistant' && a.vis[v].pairId && pairOf(a.vis[v].pairId));
    const start = (v) => pairStartMs(pairOf(a.vis[v].pairId));
    let cells = L.head != null && !L.injected ? '<i class="u" data-vi="' + L.head + '" data-tip="' + escapeHtml(addrStr(L.ord) + '\n' + clip(L.text, 200)) + '"></i>' : '';
    let total = 0;
    mine.forEach((v, i) => {
      const turn = a.vis[v], p = pairOf(turn.pairId), g = acts[turn.pairId];
      const end = i + 1 < mine.length ? start(mine[i + 1]) : g ? g.t1 : pairEndMs(p);
      const took = Math.min(Math.max(end - start(v), 2000), 300000) / 1000;
      total += took; steps++;
      const calls = (turn.blocks || []).filter(b => b && b.type === 'tool_use');
      const spawned = calls.some(b => isSpawnCall(b.name, b.input || {}));
      const failed = calls.filter(b => b.id && a.results[b.id] && a.results[b.id].is_error).length;
      const w = g && calls.length ? g.weight : 1;
      const cls = w === 4 ? 'edit' : spawned ? 'agents' : w === 3 ? 'ran' : w === 2 ? 'look' : 'talk';
      const at = a.at[v] || {};
      const words = stepLabel(turn).replace(/<[^>]*>/g, '');
      cells += '<i class="' + cls + (failed ? ' x' : '') + (a.saidBy[turn.pairId] ? ' s' : '') + '" style="flex-grow:' + Math.round(took) + ';height:' + (cls === 'agents' ? 48 : tapeHeight(w, g ? g.changed : 0)) + '%" data-vi="' + v + '"' +
        ' data-tip="' + escapeHtml(addrStr(at.ord, at.step)) + '\n' + words.slice(0, 200) + '\n' + escapeHtml(fmtSpan(end - start(v)) + (failed ? ', ' + plural(failed, 'failed call') : '')) + '"></i>';
    });
    if (!cells) return '';
    const n = addrStr(L.ord);
    return '<div class="tape-turn" style="flex-grow:' + Math.max(2, Math.round(total)) + '" data-vi="' + L.first + '"><span class="tape-n d' + Math.min(n.length, 4) + '">' + n + '</span><span class="tape-cells">' + cells + '</span></div>';
  }).join('');
  return steps < 3 ? '' : '<div class="tape-track">' + html + '</div><div class="tape-now" id="tape-now"></div><button class="tape-more" title="Open the clock&#10;Every request, tool and agent against the time of day.">clock</button>';
}
function renderTape() {
  if (!rpTape || replay.active) return;
  const t = stageThread();
  const key = t ? sessionRevision + '|' + pairs.length + '|' + t.key : '';
  if (key === tapeKey) return;
  tapeKey = key;
  rpTape.innerHTML = t ? tapeHtml(t) : '';
  rpTape.classList.toggle('not-you', !!(t && t.agentOf));
  rpBar.classList.toggle('no-tape', !rpTape.innerHTML);
}
// Where the reader is, on the tape: the step at or before turn vi.
function tapeSync(vi) {
  const now = $id('tape-now');
  if (!now || !rpTape.querySelectorAll || rpTape.offsetParent === null) return;
  let cell = null;
  for (const c of rpTape.querySelectorAll('.tape-cells i')) { if (+c.dataset.vi > vi) break; cell = c; }
  for (const x of rpTape.querySelectorAll('.tape-turn.now')) x.classList.remove('now');
  cell = cell || rpTape.querySelector('.tape-cells i');
  if (!cell) return;
  cell.closest('.tape-turn').classList.add('now');
  now.style.transform = 'translateX(' + (cell.getBoundingClientRect().left - rpTape.getBoundingClientRect().left - 1) + 'px)';
}
if (rpTape && rpTape.addEventListener) rpTape.addEventListener('click', (e) => {
  if (e.target.closest('.tape-more')) { setTape(true); return; }
  const at = e.target.closest('[data-vi]');
  if (at) convoToTurn(+at.dataset.vi);
});

let rpStripKey = '';
let rpZeroTries = 0;
function renderReplayStrip(force) {
  renderTape();
  const span = rpSpan();
  if (!span) {
    rpGut.innerHTML = ''; rpAxis.innerHTML = ''; rpRules.innerHTML = '';
    rpBody.innerHTML = ''; rpBreaks.innerHTML = ''; rpStripKey = '';
    rpBar.classList.add('rp-empty');
    return;
  }
  rpBar.classList.remove('rp-empty');
  // The thread the rail has selected draws FULL; every other thread's
  // items ghost. Same resolution the stage uses — one selection, two
  // surfaces.
  const selT = stageThread();
  const selKey = selT ? selT.key : '';
  // Label visibility and the clock ruler need the frame's width in
  // PIXELS, so the measurement is part of the KEY: entering replay from
  // the requests tab renders once while #session-view is still hidden
  // (the hash route is async), and that zero-width draw — no ticks, no
  // span labels — must not be the cached answer forever.
  const frameW = (rpScroll.getBoundingClientRect ? rpScroll.getBoundingClientRect().width : 0) || 0;
  // The cursor is NOT in the key — it moves the handle, never the lanes.
  const key = pairs.length + '|' + (sliceActive() ? replay.sliceA + '-' + replay.sliceB : '-') +
    '|' + replay.zoom.toFixed(3) + '|' + openStarts.size + '|' + span.t0 + '|' + span.t1 + '|' + selKey +
    '|' + Math.round(frameW);
  if (rpStripKey === key && !force) return;
  rpStripKey = key;
  // A zero-width draw is a measurement that has not happened yet: ask
  // for one more frame (bounded — a strip that is never on screen must
  // not spin) and let the re-measure repair it.
  if (frameW > 0) rpZeroTries = 0;
  else if (rpZeroTries < 5 && typeof requestAnimationFrame === 'function') {
    rpZeroTries++;
    requestAnimationFrame(() => renderReplayStrip(true));
  }
  const L = laneData();
  // ONE mapping, idle compressed: every x on this strip comes from it.
  const sc = rpScale(span);
  const px = (t) => scaleX(sc, t) / sc.px * 100;
  const pct = (t) => px(t).toFixed(3);
  // An item entirely outside the axis, or buried inside a compressed
  // break, has no honest position — the ghost lanes drop it instead of
  // piling it on a boundary. Anything partly inside draws clipped.
  const hidden = (a, b) => {
    if (b < span.t0 || a > span.t1) return true;
    for (const s of sc.segs) if (s.kind === 'break' && a >= s.t0 && b <= s.t1) return true;
    return false;
  };
  const clock = (t) => fmtTime(new Date(t)) + ' \u00b7 +' + fmtClock(t - span.t0);
  const seekOf = (pairId, fallback) => {
    const p = pairOf(pairId);
    return p ? pairEndMs(p) : fallback;
  };
  const bar = (cls, a, b, seek, tip, li, ln) => {
    const x0 = px(a), x1 = px(b);
    // .w24 gates the labels on REAL pixels: an unmeasured frame says
    // nothing rather than guessing what fits.
    const wide = frameW > 0 && (x1 - x0) / 100 * sc.px >= 24;
    return '<span class="rp-span ' + cls + (wide ? ' w24' : '') +
      '" data-rpt="' + seek + '" style="left:' + x0.toFixed(3) + '%;width:' + Math.max(0, x1 - x0).toFixed(3) + '%' + '"' +
      ' data-tip="' + escapeHtml(tip) + '">' +
      (li ? '<span class="rp-lbl i">' + escapeHtml(li) + '</span>' : '') +
      (ln ? '<span class="rp-lbl n">' + escapeHtml(ln) + '</span>' : '') + '</span>';
  };
  const lane = (name, inner) => '<div class="rp-lane" data-lane="' + name + '">' + inner + '</div>';
  // Ghost everything the selection does not own. An agent span has TWO
  // keys that count as ownership (the parent that spawned it, and the
  // child itself), hence the optional second key.
  const oth = (k, k2) => (selKey && k !== selKey && (k2 == null || k2 !== selKey) ? ' other' : '');

  // The clock row: a ruler in the READER's local zone, exactly like
  // fmtTime — so the axis and the span tips agree. The offset is
  // anchored to the DATA (the span's own start), never to today: a July
  // trace read in January must not be ruled an hour off its own tips.
  // A DST transition INSIDE the span still shifts one side by an hour
  // (docs/design/replay-stage.md, "Not done").
  let axis = '';
  let rules = '';
  let breaks = '';
  // The compressed stretches first: a hatched column across the lanes,
  // and in the clock row how much time it stands for (coarse — a break
  // is minutes and hours, never seconds). The label is ANCHORED inside
  // the track: a break against either edge (the cursor sitting hours
  // past the thread's last pair puts one there) would otherwise centre
  // its label half off screen.
  const skipBoxes = [];
  for (const s of sc.segs) {
    if (s.kind !== 'break') continue;
    const l = s.x0 / sc.px * 100, w = (s.x1 - s.x0) / sc.px * 100;
    const skipped = fmtSpanCoarse(s.t1 - s.t0);
    const lw = skipped.length * 6 + 4;   // 10px monospace
    let cls = '', at = (s.x0 + s.x1) / 2, lo = at - lw / 2;
    if (sc.px - s.x1 <= 40) { cls = ' at-end'; at = s.x1; lo = at - lw; }
    else if (s.x0 <= 40) { cls = ' at-start'; at = s.x0; lo = at; }
    // Two gaps side by side leave room for one label; the hatch still says
    // there are two.
    const room = !skipBoxes.some(b => lo < b[1] + 4 && lo + lw > b[0] - 4);
    if (room) skipBoxes.push([lo, lo + lw]);
    breaks += '<i class="rp-break" style="left:' + l.toFixed(3) + '%;width:' + w.toFixed(3) + '%"></i>';
    if (room) axis += '<span class="rp-bk' + cls + '" style="left:' + (at / sc.px * 100).toFixed(3) + '%"' +
      ' data-tip="' + escapeHtml('idle \u00b7 ' + skipped + '\n' + clock(s.t0) + ' \u2013 ' + fmtTime(new Date(s.t1)) +
        '\n---\n> nothing on this thread\u2019s wire; the axis skips it') + '">' +
      escapeHtml(skipped) + '</span>';
  }
  // The ruler is stepped PER BUSY SEGMENT, over that segment's own time
  // and its own pixels: stepping it over the whole extent would pick the
  // ladder rung for 9h54m and rule an hour of work with two ticks. Busy
  // segments share pixels in proportion to their duration, so they all
  // land on the same step; a short one may take a coarser rung from the
  // 72px floor, which is the floor doing its job. Every tick is inside
  // busy time by construction — no filter needed.
  const tz = new Date(span.t0).getTimezoneOffset();
  for (const s of sc.segs) {
    if (s.kind !== 'busy') continue;
    for (const k of axisTicks(s.t0, s.t1, frameW > 0 ? s.x1 - s.x0 : 0, tz)) {
      const x = scaleX(sc, k.t);
      // A tick label that would collide with a skip label loses its
      // TEXT, never its hairline: two overlapping clocks read as one
      // wrong one.
      let clear = true;
      for (const b of skipBoxes) if (x + 36 > b[0] && x < b[1]) clear = false;
      axis += '<span class="rp-tick' + (k.major ? ' major' : '') +
        '" style="left:' + (x / sc.px * 100).toFixed(3) + '%">' +
        (clear ? escapeHtml(k.label) : '') + '</span>';
      if (k.major) rules += '<i class="rp-rule" style="left:' + (x / sc.px * 100).toFixed(3) + '%"></i>';
    }
  }

  // turns: one BLOCK per working loop, from the instant the prompt hit
  // the wire (the block's accent edge — what the human lane's point
  // was) to the loop's last reply. The minimap's clickable unit (rev
  // 6): the number shows whenever the block can hold it, the prompt's
  // words at full depth, the tally on hover. data-rpj is the jump
  // target outside replay (the prompt's own instant, so the convo
  // lands on the turn's head); data-rpt stays the seek while
  // replaying (where the prompt became visible).
  let turns = '';
  for (const x of L.turns) {
    if (hidden(x.t0, x.t1)) continue;
    const n = addrStr(x.ord);
    const tally = [
      x.steps + ' step' + (x.steps === 1 ? '' : 's'),
      x.calls ? x.calls + ' call' + (x.calls === 1 ? '' : 's') : '',
      x.agents ? x.agents + ' agent' + (x.agents === 1 ? '' : 's') : '',
    ].filter(Boolean).join(' \u00b7 ');
    const marks = [
      x.cuts ? '\u2702 ' + x.cuts + ' compaction' + (x.cuts === 1 ? '' : 's') : '',
      x.failed ? '\u2717 ' + x.failed + ' failed request' + (x.failed === 1 ? '' : 's') : '',
    ].filter(Boolean).join(' \u00b7 ');
    const tip = n + ' \u00b7 ' + tally +
      (x.label ? '\n' + x.label : '') +
      (x.injected ? '\nstarted by the harness: ' + x.injected : '') +
      '\n' + clock(x.t0) + ' \u00b7 ' + fmtSpan(x.t1 - x.t0) + (marks ? '\n' + marks : '') +
      '\n---\n> click goes there';
    const x0 = px(x.t0), x1 = px(x.t1);
    const wide = frameW > 0 && (x1 - x0) / 100 * sc.px >= 24;
    turns += '<span class="rp-span rp-turn' + (x.injected ? ' inj' : '') + oth(x.threadKey) + (wide ? ' w24' : '') +
      '" data-rpt="' + seekOf(x.pairId, x.t0) + '" data-rpj="' + x.t0 + '" data-t0="' + x.t0 + '" data-t1="' + x.t1 + '"' +
      ' style="left:' + x0.toFixed(3) + '%;width:' + Math.max(0, x1 - x0).toFixed(3) + '%"' +
      ' data-tip="' + escapeHtml(tip) + '">' +
      '<span class="rp-lbl i">' + n + '</span>' +
      '<span class="rp-lbl n">' + n + (x.label ? ' \u00b7 ' + escapeHtml(x.label) : '') + '</span></span>';
  }

  // model: the pair itself, [request start, response end]
  let model = '';
  for (const x of L.model) {
    if (hidden(x.t0, x.t1)) continue;
    const tip = 'model \u00b7 ' + addrStr(x.ord, x.step) + '\n' + clock(x.t0) +
      '\n' + fmtSpan(x.t1 - x.t0) + (x.stop ? ' \u00b7 stop ' + x.stop : '') + '\n---\n> click goes there';
    model += bar('model' + (x.err ? ' err' : '') + oth(x.threadKey), x.t0, x.t1, x.t1, tip, '', '');
  }
  // a request still in flight: a dashed stub hugging the live edge.
  // Its start is normally the newest known time, so its true extent is
  // zero width — a marker with a floor, never a duration claim (the
  // tip says when it started; nothing here reads the clock).
  openStarts.forEach((st) => {
    const t = (st && st.ts ? st.ts : 0) * 1000;
    if (!t || t > span.t1) return;
    const tip = 'model \u00b7 in flight\nstarted ' + clock(t) +
      '\n---\n> no response yet; the tape ends at the newest known time';
    const w = Math.max(0, 100 - px(t));
    model += '<span class="rp-span model open" data-rpt="' + t + '" style="right:0;width:max(' + w.toFixed(3) + '%,12px)"' +
      ' data-tip="' + escapeHtml(tip) + '"></span>';
  });

  // tools + waiting: the SAME gap lane, classified by whether the
  // reply made calls (threadTimeSplit's own rule); waiting is dimmed.
  let tools = '';
  for (const g of L.tools) {
    if (hidden(g.t0, g.t1)) continue;
    const uniq = [];
    for (const n of g.names || []) if (n && uniq.indexOf(n) === -1) uniq.push(n);
    const tip = 'tools \u00b7 ' + g.count + ' call' + (g.count === 1 ? '' : 's') + '\n' + clock(g.t0) +
      '\n' + fmtSpan(g.t1 - g.t0) + (uniq.length ? '\n' + uniq.join(', ') : '') +
      '\n---\n> one gap covers parallel calls: the wire has no per-call time';
    const kind = g.weight === 4 ? ' edit' : g.weight === 2 ? ' look' : '';
    tools += bar('tools' + kind + oth(g.threadKey), g.t0, g.t1, seekOf(g.pairId, g.t0), tip,
      uniq.map(n => n.slice(0, 1)).join(''), uniq.join(' '));
  }
  for (const g of L.waiting) {
    if (hidden(g.t0, g.t1)) continue;
    const tip = 'waiting\n' + clock(g.t0) + '\n' + fmtSpan(g.t1 - g.t0) +
      '\n---\n> no tool call: the harness came back on its own';
    tools += bar('waiting' + oth(g.threadKey), g.t0, g.t1, seekOf(g.pairId, g.t0), tip, '', 'waiting');
  }

  // agents: child threads stacked on the rows sessionLanes assigned,
  // capped — the rest fold into one row rather than growing the frame.
  // A span is in focus when the selected thread spawned it OR IS it, so
  // a child selected in the rail keeps its own span full.
  const arows = [];
  let folded = 0;
  for (const a of L.agents) {
    if (hidden(a.t0, a.t1)) continue;
    const r = a.row < RP_AGENT_ROWS ? a.row : RP_AGENT_ROWS;
    if (r === RP_AGENT_ROWS) folded++;
    const label = a.label || a.agentType || 'subagent';
    const tip = 'agent \u00b7 ' + label + '\n' + clock(a.t0) + '\n' + fmtSpan(a.t1 - a.t0) +
      '\n---\n> click jumps to where its work landed';
    arows[r] = (arows[r] || '') + bar('agent' + (r === RP_AGENT_ROWS ? ' more' : '') +
      oth(a.parentKey, a.threadKey), a.t0, a.t1, a.t1, tip, '', label);
  }

  // harness: moments, not spans — a compaction and a failed request.
  let harness = '';
  for (const c of L.cuts) {
    if (hidden(c.t, c.t)) continue;
    const tip = 'compaction' + (c.mode ? ' \u00b7 ' + c.mode : '') + '\n' + clock(c.t) +
      '\n---\n> the context window collapsed here';
    harness += '<span class="rp-mark cut' + oth(c.threadKey) + '" data-rpt="' + c.t + '" style="left:' + pct(c.t) + '%"' +
      ' data-tip="' + escapeHtml(tip) + '"><span class="rp-mk">\u2702</span></span>';
  }
  for (const f of L.failed) {
    if (hidden(f.t, f.t)) continue;
    const tip = 'failed request' + (f.status ? ' \u00b7 ' + f.status : '') + '\n' + clock(f.t) +
      '\n---\n> it produced no turn; the retry is the next request';
    harness += '<span class="rp-mark err' + oth(f.threadKey) + '" data-rpt="' + f.t + '" style="left:' + pct(f.t) + '%"' +
      ' data-tip="' + escapeHtml(tip) + '"><span class="rp-mk">\u2717</span></span>';
  }

  // Fixed geometry: an empty lane stays, labelled — a client with no
  // spawn tool reads as zero agents, never as a missing row.
  // The clock cell carries the fold chevron (rev 3): outside replay the
  // lanes collapse to the clock row, which stays the reopen target.
  let gut = '<span class="rp-glbl rp-g0"><button class="rp-clps" aria-expanded="' + rpFull + '" aria-label="Fold the clock" title="Fold the clock">' + UI_ICONS.chevronRight + '</button>clock</span><span class="rp-glbl">asks</span>' +
    '<span class="rp-glbl">model</span><span class="rp-glbl">tools</span>';
  let body = lane('turns', turns) + lane('model', model) + lane('tools', tools);
  const nrows = Math.max(1, arows.length);
  for (let i = 0; i < nrows; i++) {
    gut += '<span class="rp-glbl">' +
      (i === 0 ? 'agents' : (i === RP_AGENT_ROWS ? '+' + folded + ' more' : '')) + '</span>';
    body += lane('agents', arows[i] || '');
  }
  gut += '<span class="rp-glbl">harness</span>';
  body += lane('harness', harness);
  rpGut.innerHTML = gut;
  rpAxis.innerHTML = axis;
  rpRules.innerHTML = rules;
  rpBody.innerHTML = body;
  // Above the lanes, below the veil: a span that straddles skipped time
  // draws across it and the hatch covers what was not shown.
  rpBreaks.innerHTML = breaks;
  rpLanes.dataset.depth = rpDepth();
  rpTrack.style.width = (replay.zoom > 1 ? (replay.zoom * 100).toFixed(2) : '100') + '%';
}

// The playhead stays reachable during playback, but the strip only
// scrolls when the handle LEAVES the frame — following it continuously
// would be constant motion (ui.md 5).
function rpFollowHandle(frac) {
  if (!rpScroll.getBoundingClientRect) return;
  const frameW = rpScroll.getBoundingClientRect().width || 0;
  const trackW = frameW * replay.zoom;
  if (!frameW || trackW <= frameW + 1) return;
  const x = frac * trackW;
  const at = rpScroll.scrollLeft || 0;
  if (x >= at + 8 && x <= at + frameW - 8) return;
  rpScroll.scrollLeft = Math.max(0, Math.min(trackW - frameW, x - frameW / 2));
}

// Live: the capture grew (a pair landed, a request started). Redraw the
// strip and keep the newest edge in view when the reader was already
// there — terminal semantics, never yank a strip being read.
// The tape's labels are placed against the frame's width at render time, so
// a new width redraws them, whether the window changed or evidence opened
// beside the page.
let rpWidth = 0;
if (typeof ResizeObserver === 'function') new ResizeObserver(() => {
  const w = Math.round(rpScroll.getBoundingClientRect().width);
  if (!w || w === rpWidth || view !== 'session') return;
  rpWidth = w;
  renderReplayStrip(true);
}).observe(rpScroll);

function rpLiveRefresh() {
  // The strip is the session view's overview (rev 3): it grows on every
  // landed pair whether or not a replay is running. Replay's own chrome
  // (the bar, the stage) refreshes only while replaying.
  if (!replay.active && view !== 'session') return;
  const frameW = (rpScroll.getBoundingClientRect ? rpScroll.getBoundingClientRect().width : 0) || 0;
  const atEdge = !!frameW && (rpScroll.scrollLeft || 0) + frameW >= frameW * replay.zoom - 2;
  renderReplayStrip(true);
  if (replay.active) {
    renderReplayBar();
    renderStage(); // a start event rebuilds no pane, but it IS the live state
  } else rpQueueSyncRead();
  if (atEdge) rpScroll.scrollLeft = Math.max(0, frameW * replay.zoom - frameW);
}

function renderReplayBar() {
  // The strip's axis, not the pairs' — the handle must sit on the same
  // scale as the lanes it points into (an open request stretches both).
  const span = rpSpan();
  if (!span) return;
  const dur = Math.max(1, span.t1 - span.t0);
  // The playhead rides the SCALE, like every mark on the strip — inside a
  // compressed break included, so it never drifts off the lanes it points
  // into. The clock below it stays real time (the ruler compresses; the
  // clock does not lie).
  const sc = rpScale(span);
  const frac = Math.min(1, Math.max(0, scaleX(sc, replay.cursor) / sc.px));
  // the veil covers the FUTURE: from the playhead to the right edge
  rpVeil.style.left = (frac * 100).toFixed(3) + '%';
  rpHandle.style.left = (frac * 100).toFixed(3) + '%';
  // The terminal the human is looking at shows wall-clock: the absolute
  // local time first, the tape offset after it.
  rpTime.textContent = fmtTime(new Date(replay.cursor)) + ' \u00b7 +' +
    fmtClock(replay.cursor - span.t0) + ' / ' + fmtClock(dur);
  renderLiveChip();
  // The slice band + chip: the selected window, its size, and the two
  // actions it affords (export the artifact, clear the selection).
  if (sliceActive()) {
    const lo = Math.min(replay.sliceA, replay.sliceB);
    const hi = Math.max(replay.sliceA, replay.sliceB);
    const sx0 = scaleX(sc, lo) / sc.px * 100, sx1 = scaleX(sc, hi) / sc.px * 100;
    rpSlice.style.display = 'block';
    rpSlice.style.left = sx0.toFixed(3) + '%';
    rpSlice.style.width = Math.max(0, sx1 - sx0).toFixed(3) + '%';
    const w = slicePairs(pairs);
    rpSliceChip.style.display = 'inline-flex';
    rpSliceChip.innerHTML = 'slice ' + fmtClock(lo - span.t0) + '\u2013' + fmtClock(hi - span.t0) +
      ' \u00b7 ' + w.length + ' request' + (w.length === 1 ? '' : 's') +
      (IS_SNAPSHOT || !w.length ? '' : ' <button class="btn" id="rp-slice-export" title="Download a page holding exactly these requests">export</button>') +
      ' <button class="icon-btn" id="rp-slice-clear" aria-label="Clear the slice" title="Clear the slice, keep replaying">' + UI_ICONS.x + '</button>';
    const ex = document.getElementById('rp-slice-export');
    if (ex) ex.onclick = () => {
      const b = sliceBoundPairs(w);
      if (!b) return;
      location.href = '/api/slice.html?from=' + encodeURIComponent(b.lo.id) + '&to=' + encodeURIComponent(b.hi.id);
    };
    const cl = document.getElementById('rp-slice-clear');
    if (cl) cl.onclick = clearSlice;
  } else {
    rpSlice.style.display = 'none';
    rpSliceChip.style.display = 'none';
    rpSliceChip.innerHTML = '';
  }
  renderReplayStrip();
  rpFollowHandle(frac);
}

// The live chip: STATE while the cursor sits at the newest landed pair
// (the page is tailing), a CONTROL when the reader is behind. Never on a
// reading page — a saved trace has no edge to chase.
// It renders on EVERY bar update (a playback tick, a landed pair), so it
// rewrites only when the state actually flips: rebuilding the markup
// under the reader's pointer would destroy the button mid-hover and can
// eat the click that was aimed at it.
let rpLiveState = null;
function renderLiveChip() {
  if (!rpLive) return;
  const s = IS_READING ? null : replaySpan(pairs);
  const state = IS_READING ? 'reading' : (s && replay.cursor >= s.t1 - 0.5 ? 'edge' : 'behind');
  if (rpLiveState === state) return;
  rpLiveState = state;
  rpLive.innerHTML = state === 'reading' ? ''
    : state === 'edge'
    ? '<span class="at-edge status connected" title="At the newest request; the next one moves the playhead and the conversation follows">live</span>'
    : '<button class="btn" id="rp-live-btn" title="The run has moved on. Back to the newest request (End)">back to live</button>';
  const b = document.getElementById('rp-live-btn');
  if (b) b.onclick = seekEnd;
}

// Every cursor change rebuilds the convo as of the cursor, and its
// BOTTOM is the newest visible turn — the moment. So a seek, a step, a
// chapter jump and a playback tick all land there, instantly: a rebuilt
// pane has no scroll position worth animating from, and playback would
// otherwise be continuous motion (ui.md 5).
// The tail path passes { follow: false } — it decides by where the
// reader was (terminal semantics: stick when you're there, never yank).
function refreshReplay(opts) {
  renderReplayBar();
  if (view === 'session') showSession(sessionSelKey);
  if (view === 'session' && (!opts || opts.follow !== false)) convoToBottom();
}

// ---- the stage (#stage): the beat, the tally ----
// Rendered at the TOP of the threads column while replaying, torn down
// with replay. Two readings of ONE cursor: WHAT the agent did at this
// step (the beat, from the selected thread) and WHAT it has called so
// far (the tally). The moment itself is the strip's cursor — the frame
// states WHERE, the stage states WHAT.

// The thread the stage reads: the selection, resolved against the WHOLE
// capture (the cursored threads lose every loop still ahead).
function stageThread() {
  const all = fullThreads();
  return all.length ? resolveThreadSel(all, sessionSelKey) : null;
}

// So far: which tools were called and how often as of the cursor, then
// the coarse marks. The ONE place the per-tool call count is stated.
function stageSoFar(L, key) {
  const c = soFar(L, replay.cursor, key);
  if (!c.steps) return '';
  const names = Object.keys(c.tools).sort((a, b) => c.tools[b] - c.tools[a]);
  const parts = [];
  for (const n of names.slice(0, 4)) parts.push(escapeHtml(n) + ' ' + c.tools[n]);
  if (names.length > 4) parts.push('+' + (names.length - 4));
  if (c.agents) parts.push(c.agents + ' agent' + (c.agents === 1 ? '' : 's'));
  if (c.failed) parts.push(c.failed + ' failed');
  if (c.cuts) parts.push(c.cuts + ' compaction' + (c.cuts === 1 ? '' : 's'));
  if (!parts.length) return '';
  return '<div class="st-sofar">So far: ' + parts.join(' \u00b7 ') + '</div>';
}

function stageBeat(t) {
  const b = t ? beatAt(t, replay.cursor, pairOf) : null;
  if (!b) return '<div class="sb"><div class="sb-none">before the first response</div></div>';
  let cap = '<span class="sb-turn mono">' + addrStr(b.ord, b.step) + '</span>';
  cap += ' \u00b7 ' + fmtSpan(b.dur);
  if (b.stop) cap += ' \u00b7 stop ' + escapeHtml(b.stop);
  // The loop's HEAD: the task this step serves. Harness-authored heads
  // are not tasks, so beatAt hands back '' for them and no line renders.
  const head = b.head
    ? '<div class="sb-head" data-rpchap="' + b.ord + '" data-tip="' +
      escapeHtml('the ask this step serves\n' + b.head + '\n---\n> click goes to it') +
      '">' + escapeHtml(b.head) + '</div>'
    : '';
  let rows = '';
  // One row per call, the fold body reusing the convo pane's own
  // renderer (tool_use fused with its tool_result) — a spawn keeps its
  // purple title and its "open thread" link into the child.
  const results = buildToolResultIndex((t && t.turns) || []);
  let turn = null;
  for (const x of (t && t.turns) || []) if (x && x.role === 'assistant' && x.pairId === b.pairId) turn = x;
  const spawned = {};
  for (const s of b.spawns || []) if (s.id) spawned[s.id] = 1;
  let ci = 0;
  for (const blk of (turn && turn.blocks) || []) {
    if (!blk || (blk.type !== 'tool_use' && blk.type !== 'server_tool_use')) continue;
    const c = b.calls[ci++] || {};
    // ok is a wire fact (the result's is_error) or absent — never a guess
    const mark = c.ok == null ? '<span class="sb-mark" title="no result captured">\u2014</span>'
      : c.ok ? '<span class="sb-mark ok">ok</span>'
      : '<span class="sb-mark err">err</span>';
    rows += '<div class="sb-row' + (blk.id && spawned[blk.id] ? ' spawn' : '') + '">' +
      renderBlockS(blk, results, true) + mark + '</div>';
  }
  if (b.reply) {
    rows += '<div class="sb-line"><span class="sb-lbl">reply</span>' +
      '<span class="sb-txt">' + escapeHtml(b.reply) + '</span></div>';
  }
  if (b.thinking) {
    rows += '<div class="sb-line sb-think"><span class="sb-lbl">stated reasoning</span>' +
      '<span class="sb-txt">' + escapeHtml(b.thinking) + '</span></div>';
  }
  const tk = b.tokens || {};
  let foot = '';
  if (tk.prompt) {
    let amt = fmtCompact(tk.prompt);
    if (tk.delta) amt += ' (' + (tk.delta > 0 ? '+' : '\u2212') + fmtCompact(Math.abs(tk.delta)) + ')';
    if (tk.cachePct != null) amt += ' \u00b7 cache ' + tk.cachePct + '%';
    foot = '<div class="sb-foot"><span class="sb-lbl">window</span>' +
      '<span class="sb-gap"></span><span class="sb-amt">' + escapeHtml(amt) + '</span></div>';
  }
  return '<div class="sb"><div class="sb-cap">' + cap + '</div>' +
    head + rows + foot + '</div>';
}

function stageInner() {
  const t = stageThread();
  return stageBeat(t) + stageSoFar(laneData(), t ? t.key : '');
}
function stageHtml() {
  if (!replay.active) return '';
  try { return '<div id="stage">' + stageInner() + '</div>'; }
  catch (e) { return '<div id="stage">' + brokenItem('stage', '', e) + '</div>'; }
}
// Live refresh: a pair landed or a request started, and the threads pane
// was not rebuilt (a start event carries no pair). Patch it in place.
function renderStage() {
  const el = document.getElementById('stage');
  if (!el) return;
  try { el.innerHTML = stageInner(); }
  catch (e) { el.innerHTML = brokenItem('stage', '', e); }
}

// Chapters: the working-loop heads of the selected thread, as cursor
// stops. A loop is only readable once its first response landed, so the
// stop is that pair's END (the boundary visibleAt uses); a loop whose
// request was never captured has no honest time and is skipped.
function chapterStops() {
  const t = stageThread();
  const out = [];
  for (const ch of (t ? chaptersOf(t, pairOf) : [])) {
    const p = ch.pairId ? pairOf(ch.pairId) : null;
    if (p && p.request) out.push(pairEndMs(p));
  }
  out.sort((a, b) => a - b);
  return out;
}
function seekChapter(dir) {
  const stops = chapterStops();
  let target = null;
  if (dir > 0) { for (const s of stops) if (s > replay.cursor + 0.5) { target = s; break; } }
  else { for (const s of stops) if (s < replay.cursor - 0.5) target = s; }
  if (target == null) return;
  seekReplay(target);
  updateReplayHash();
}

// Deep-link anchor: #/session/<key>/@<pair-id> — pair ids survive
// cross-run history merges where wall-clock offsets wouldn't. Only
// written when paused (replaceState is rate-limited by browsers).
function updateReplayHash() {
  if (!replay.active || replay.playing || view !== 'session' || !sessionSelKey) return;
  const base = threadHash(sessionSelKey);
  // A slice deep-links as a RANGE — @a..b, the window's edge pair ids.
  if (sliceActive()) {
    const b = sliceBoundPairs(slicePairs(pairs));
    if (b) { history.replaceState(null, '', base + '/@' + encodeURIComponent(b.lo.id) + '..' + encodeURIComponent(b.hi.id)); return; }
  }
  const a = anchorAt(replayEvents(pairs), replay.cursor);
  history.replaceState(null, '', a ? base + '/@' + encodeURIComponent(a.id) : base);
}

// The stage's seek — the beat's head, to that loop's chapter stop.
// Delegated: #stage is rewritten on every cursor change.
threadsEl.addEventListener('click', (e) => {
  const el = e.target && e.target.closest ? e.target.closest('[data-rpchap]') : null;
  if (!el) return;
  e.preventDefault();
  const ord = parseInt(el.dataset.rpchap, 10);
  const th = stageThread();
  for (const c of (th ? chaptersOf(th, pairOf) : [])) {
    if (c.ord !== ord || !c.pairId) continue;
    const p = pairOf(c.pairId);
    if (p && p.request) { seekReplay(pairEndMs(p)); updateReplayHash(); }
    return;
  }
});

// A saved run plays from its first ask; a live one opens at the edge and
// follows. The button gives the focus back, so Space is play and pause.
replayToggle.onclick = () => {
  if (replay.active) exitReplay();
  else if (IS_READING) { enterReplay(rpHome()); startPlayback(); }
  else enterReplay();
  replayToggle.blur();
};
// Exiting is exiting: snapping to the live edge is the transport's job
// (⏭ / the live chip), never the button that leaves the mode.
rpExit.textContent = 'Exit replay';
rpExit.title = 'Exit replay (Esc)';
rpExit.onclick = exitReplay;
rpRestart.onclick = () => {
  if (!replay.active) enterReplay();
  seekReplay(rpHome());
  updateReplayHash();
};
rpEnd.onclick = seekEnd;
rpPlay.onclick = () => {
  if (replay.playing) { pausePlayback(); updateReplayHash(); }
  else startPlayback();
};
document.querySelectorAll('.rp-speed').forEach(btn => {
  btn.onclick = () => {
    replay.speed = parseFloat(btn.dataset.speed) || 1;
    document.querySelectorAll('.rp-speed').forEach(b => b.classList.toggle('active', b === btn));
    if (replay.playing) { clearTimeout(replay.timer); scheduleTick(); }
  };
});

let rpDragging = false;
let rpSliceDrag = false;
let rpClickSeek = null;   // a span was pressed: a click jumps, a drag scrubs
let rpDownX = 0;
function timeFromPointer(e) {
  const sc = rpScale();
  if (!sc) return null;
  // The track's visual rect already accounts for the strip's own
  // horizontal scroll, so zoomed scrubbing needs no extra math. The
  // fraction goes back through the SCALE — scrubbing across a compressed
  // break is fast, and every other pixel is real time.
  const rect = rpTrack.getBoundingClientRect();
  const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
  return scaleT(sc, frac * sc.px);
}
function seekFromPointer(e) {
  const t = timeFromPointer(e);
  if (t != null) seekReplay(t);
}
rpTrack.addEventListener('pointerdown', (e) => {
  // Outside replay the bar is the MINIMAP: a click jumps the convo to
  // the turn at that instant and nothing scrubs (rev 4 — the first cut
  // entered replay on any touch, which made an overview click a mode
  // switch). Replay entry stays on ⏵ / Space / the arrows.
  if (!replay.active) {
    const el = e.target && e.target.closest ? e.target.closest('[data-rpt]') : null;
    // a turn block jumps to its PROMPT (data-rpj), not to where the
    // prompt became visible — the convo lands on the turn's head
    const t = el ? parseFloat(el.dataset.rpj || el.dataset.rpt) : timeFromPointer(e);
    if (t != null && isFinite(t)) rpJumpConvoTo(t, !!(el && el.dataset.rpj));
    return;
  }
  try { rpTrack.setPointerCapture(e.pointerId); } catch {}
  // Shift+drag selects a slice; a plain drag scrubs the cursor.
  if (e.shiftKey) {
    const t = timeFromPointer(e);
    if (t == null) return;
    rpSliceDrag = true;
    pausePlayback();
    replay.sliceA = t;
    replay.sliceB = t;
    renderReplayBar();
    return;
  }
  rpDragging = true;
  rpDownX = e.clientX;
  // A press on a SPAN defers: a click jumps to that pair's end (the
  // boundary where it became visible), a drag from it still scrubs.
  const el = e.target && e.target.closest ? e.target.closest('[data-rpt]') : null;
  const t = el ? parseFloat(el.dataset.rpt) : NaN;
  if (isFinite(t)) { rpClickSeek = t; return; }
  rpClickSeek = null;
  seekFromPointer(e);
});
rpTrack.addEventListener('pointermove', (e) => {
  if (rpSliceDrag) {
    const t = timeFromPointer(e);
    if (t != null) { replay.sliceB = t; renderReplayBar(); }
  } else if (rpDragging) {
    if (rpClickSeek != null) {
      if (Math.abs(e.clientX - rpDownX) < 3) return; // a wiggle is still a click
      rpClickSeek = null;
    }
    seekFromPointer(e);
  }
});
rpTrack.addEventListener('pointerup', () => {
  if (!replay.active) return; // the minimap click already happened on pointerdown
  if (rpSliceDrag) {
    rpSliceDrag = false;
    // A shift-CLICK (no drag) selects nothing — clear instead of
    // keeping a zero-width band that filters everything out.
    if (!slicePairs(pairs).length) { clearSlice(); return; }
    replay.cursor = Math.max(replay.sliceA, replay.sliceB);
    refreshReplay();
    updateReplayHash();
    return;
  }
  if (rpClickSeek != null) { seekReplay(rpClickSeek); rpClickSeek = null; }
  rpDragging = false;
  updateReplayHash();
});
// Wheel zooms the strip around the pointer, 1x fit to 32x. The strip has
// its own handler instead of wireWheelZoom's fraction math: with idle
// compressed, a fraction of the track is not a fixed instant across a
// zoom step (the breaks keep their 28px while the busy time stretches),
// so the anchor is the TIME under the pointer, mapped back after.
// Deeper zoom is deeper reading: the width class and data-depth are
// recomputed on every step.
if (rpScroll.addEventListener) rpScroll.addEventListener('wheel', (e) => {
  if (e.shiftKey || e.ctrlKey || !e.deltaY) return;
  e.preventDefault();
  const cur = replay.zoom;
  const next = Math.max(1, Math.min(RP_ZOOM_MAX, cur * (e.deltaY < 0 ? 1.25 : 0.8)));
  if (Math.abs(next - cur) < 0.001) return;
  const r = rpScroll.getBoundingClientRect();
  const x = e.clientX - r.left;
  const before = rpScale();
  const at = before ? scaleT(before, (rpScroll.scrollLeft || 0) + x) : 0;
  replay.zoom = next;
  renderReplayStrip(true);
  const after = rpScale();
  if (after) rpScroll.scrollLeft = Math.max(0, scaleX(after, at) - x);
}, { passive: false });
