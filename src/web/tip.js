// Shared by the trace page and the runs page.
// Besides the entity escapes, drop ANSI escape sequences (captured
// terminal output is full of \u001b[1m style SGR codes) and any other
// C0 control chars \t\n\r aside: control characters are HTML parse
// errors and render as invisible junk like "[1m".
function escapeHtml(str) {
  return String(str)
    .replace(/\u001b\[[0-9;:?]*[a-zA-Z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// ---- The tip ----
// One for the page, filled from data-tip (a plain title= is folded into it on
// first hover, so the browser's own never shows). It answers one question in
// one look, so it has a grammar and no prose:
//
//   Cache<TAB>78% hit          the name, and the figure it is about
//   = 50309 14042 2            a bar of these parts
//   read: 50.3k<TAB>$0.010     a row: label, figure, second figure
//   ---                        a rule
//   > click copies it          what the pointer or a key does
//
// Any other line is text, for a hover whose whole job is the words the row
// had to cut. At most six rows: what needs more has a view of its own.
let tipDetachedGuard = function() {};
let tipFresh = function() {}; // the tip's anchor says something new: say it too
function tipHtml(text) {
  const lines = String(text || '').split('\n');
  const KV = /^([A-Za-z\d][\w .,\/+()#%\u2019-]{0,26}):[ \t]+(\S.*)$/;
  let h = '', rows = '';
  const flush = () => { if (rows) h += '<div class="tip-rows">' + rows + '</div>'; rows = ''; };
  lines.forEach((line, i) => {
    const kv = i && KV.exec(line);
    if (kv) {
      const v = kv[2].split('\t');
      rows += '<span>' + escapeHtml(kv[1]) + '</span><span>' + escapeHtml(v[0]) + '</span><span>' + escapeHtml(v[1] || '') + '</span>';
      return;
    }
    flush();
    if (!line.trim()) h += '<div class="tip-gap"></div>';
    else if (line.trim() === '---') h += '<div class="tip-sep"></div>';
    else if (line.lastIndexOf('> ', 0) === 0) h += '<div class="tip-hint">' + escapeHtml(line.slice(2)) + '</div>';
    else if (/^= [\d. ]+$/.test(line)) h += '<div class="tip-bar">' + line.slice(2).split(' ').map(n => '<i style="flex:' + (+n || 0) + '"></i>').join('') + '</div>';
    else if (!i) {
      const v = line.split('\t');
      if (!v[1] && line.length > 60) { h += '<div class="tip-text">' + escapeHtml(line) + '</div>'; return; }
      h += '<div class="tip-head"><span>' + escapeHtml(v[0]) + '</span>' + (v[1] ? '<b>' + escapeHtml(v[1]) + '</b>' : '') + '</div>';
    } else h += '<div class="tip-text">' + escapeHtml(line) + '</div>';
  });
  flush();
  return h;
}
if (document.createElement && document.body) {
  const tipEl = document.createElement('div');
  tipEl.className = 'tip';
  document.body.appendChild(tipEl);
  // 400ms (item 13): a hover panel that fires at 120ms flashes past
  // every chip on the way somewhere. Long enough to mean "I stopped
  // here", short enough that a deliberate hover never waits.
  const SHOW_DELAY = 400;
  let tipFor = null, showTimer = 0;
  const hideTip = () => { clearTimeout(showTimer); tipFor = null; tipEl.classList.remove('show'); };
  // Live re-renders replace sidebar/convo DOM under the mouse; a tip
  // anchored to a detached node would linger until the next mouse move.
  tipDetachedGuard = () => {
    if (tipFor && document.body.contains && !document.body.contains(tipFor)) hideTip();
  };
  const showTipFor = (t) => {
    tipEl.innerHTML = tipHtml(t.dataset.tip);
    tipEl.classList.add('show');
    tipEl.style.left = '0px';
    tipEl.style.top = '0px';
    const r = t.getBoundingClientRect();
    const tw = tipEl.offsetWidth, th = tipEl.offsetHeight;
    // Threads-pane anchors fly out to the RIGHT of the sidebar instead
    // of dropping below — a below-tip covered the very rows the user
    // was scanning (the whole outline under the cursor went blind).
    const pane = t.closest ? t.closest('#threads') : null;
    if (pane && pane.getBoundingClientRect) {
      const pr = pane.getBoundingClientRect();
      let x = pr.right + 8;
      if (x + tw > window.innerWidth - 8) x = Math.max(8, window.innerWidth - tw - 12);
      tipEl.style.left = x + 'px';
      tipEl.style.top = Math.max(8, Math.min(r.top, window.innerHeight - th - 8)) + 'px';
      return;
    }
    // A tip dropped below a 17px icicle row covers the rows underneath
    // it — the very ones being scrubbed (same scar as the threads
    // pane, docs/design/ui.md). Flame and lane anchors open UPWARD,
    // falling back down only when there is no room above.
    const flame = t.closest ? t.closest('.cx-flame, #rp-lanes') : null;
    let y = flame && r.top - th - 6 >= 8 ? r.top - th - 6 : r.bottom + 6;
    if (y + th > window.innerHeight - 8) y = Math.max(8, r.top - th - 6);
    tipEl.style.left = Math.max(8, Math.min(r.left, window.innerWidth - tw - 12)) + 'px';
    tipEl.style.top = y + 'px';
  };
  tipFresh = (el) => { if (tipFor === el && tipEl.classList.contains('show')) showTipFor(el); };
  document.addEventListener('mouseover', (e) => {
    const t = e.target && e.target.closest ? e.target.closest('[data-tip],[title]') : null;
    // Fold a plain title into the designed panel and kill the native one.
    // Re-reading title= each time keeps dynamic titles (theme toggle) fresh.
    if (t && t.hasAttribute('title')) { t.dataset.tip = t.getAttribute('title'); t.removeAttribute('title'); }
    if (t === tipFor) return;
    clearTimeout(showTimer);
    tipEl.classList.remove('show');
    tipFor = t;
    if (!t) return;
    // A blank tip (title="") must not summon an empty panel.
    if (!String(t.dataset.tip || '').trim()) return;
    showTimer = setTimeout(() => showTipFor(t), SHOW_DELAY);
  });
  document.addEventListener('scroll', hideTip, true);
  document.addEventListener('mouseleave', hideTip);
  document.addEventListener('click', hideTip, true);
}
