function formatJson(obj) {
  try { return escapeHtml(JSON.stringify(obj, null, 2)); } catch { return escapeHtml(String(obj)); }
}
// Fallback card for a single item whose renderer threw: one corrupt pair
// in a trace must degrade to one visible error, never a blank page.
function brokenItem(what, id, e) {
  return '<div class="broken-item">broken ' + what + (id ? ' \u00b7 ' + escapeHtml(id) : '') +
    ' \u2014 ' + escapeHtml((e && e.message) || String(e)) + '</div>';
}
function formatDuration(ms) { return ms < 1000 ? ms + 'ms' : (ms / 1000).toFixed(2) + 's'; }
// Spans of minutes and hours (where a session's time went): "820ms",
// "4.2s", "31m 09s", "2h 13m" — compact, static, never a ticking surface.
function fmtSpan(ms) {
  if (ms < 1000) return Math.round(ms) + 'ms';
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + 's';
  const m = Math.floor(s / 60), sec = Math.round(s % 60);
  if (m < 60) return m + 'm ' + (sec < 10 ? '0' : '') + sec + 's';
  const h = Math.floor(m / 60), mm = m % 60;
  return h + 'h ' + (mm < 10 ? '0' : '') + mm + 'm';
}
// The same span at the resolution a SKIPPED stretch deserves: "1h 29m",
// "12m". Seconds on an hour-long hole are noise, not precision.
function fmtSpanCoarse(ms) {
  if (ms < 60000) return fmtSpan(ms);
  const m = Math.round(ms / 60000);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60), mm = m % 60;
  return h + 'h' + (mm ? ' ' + (mm < 10 ? '0' : '') + mm + 'm' : '');
}
// A tip in the grammar tipHtml reads: a name and its figure, then rows of
// [label, figure, second figure]. A row with no figure is dropped, so callers
// list what could be said and only what is known shows.
function tipOf(head, value, rows, hint) {
  const own = (rows || []).filter(r => r && r[1] !== '' && r[1] != null && r[1] !== 0 && r[1] !== '0');
  return head + (value ? '\t' + value : '') + own.map(r => '\n' + r[0] + ': ' + r[1] + (r[2] ? '\t' + r[2] : '')).join('') + (hint ? '\n---\n> ' + hint : '');
}
// Wall-clock is always 24h — locale 12h AM/PM wastes row width and
// reads slower in a dense table.
function fmtTime(d) { return d.toTimeString().slice(0, 8); }
// Wall-clock per conversation turn, in wire seconds: an attributed reply
// uses its own request's timestamp; a user/unattributed turn inherits the
// NEXT attributed one — that request is the wire message that carried it
// (trailing gaps fall back to the previous known). 0 = no wire time.
function turnTimes(list) {
  const ts = list.map(x => {
    const p = x && x.pairId ? pairOf(x.pairId) : null;
    return p && p.request && p.request.timestamp ? p.request.timestamp : 0;
  });
  for (let i = ts.length - 2; i >= 0; i--) if (!ts[i]) ts[i] = ts[i + 1];
  for (let i = 1; i < ts.length; i++) if (!ts[i]) ts[i] = ts[i - 1];
  return ts;
}
function fmtDateTime(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + fmtTime(d);
}
function getStatusClass(status) {
  if (!status) return 'status-err';
  if (status >= 200 && status < 300) return 'status-2xx';
  if (status >= 400 && status < 500) return 'status-4xx';
  return 'status-5xx';
}

// Does the text filter find this request? Remembered per pair: reading the
// bodies of a long run takes a moment, and the chips' counts ask again.
function matchesText(pair) {
  if (!filter) return true;
  const q = filter.toLowerCase();
  if (pair._tm && pair._tm.q === q) return pair._tm.hit;
  const parts = [pair.request.method, pair.request.url, pair.response?.status];
  for (const v of [pair.request.headers, pair.request.body, pair.response?.headers, pair.response?.body]) {
    try { parts.push(JSON.stringify(v)); } catch {}
  }
  if (pair.response?.bodyRaw) parts.push(pair.response.bodyRaw);
  pair._tm = { q, hit: parts.join(' ').toLowerCase().includes(q) };
  return pair._tm.hit;
}
function passesFilters(pair) {
  if (pair.prior && !showPrior) return false;
  // A text filter searches everything: a match must never sit behind the
  // background control unseen.
  if (BACKGROUND[pair._cat] && !showBackground && activeCat === 'all' && !filter) return false;
  if (activeCat !== 'all' && pair._cat !== activeCat) return false;
  return matchesText(pair);
}
// The address of a place in the run: ask 3, step 4 -> "3.4". One format
// everywhere: outline, conversation, tape, chart, list, citation.
function addrStr(ord, step) {
  return ord == null ? '' : (ord + 1) + (step ? '.' + step : '');
}
function visibleList() { return pairs.filter(passesFilters); }

var COPY_SVG = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M0 6.75C0 5.784.784 5 1.75 5h1.5a.75.75 0 010 1.5h-1.5a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-1.5a.75.75 0 011.5 0v1.5A1.75 1.75 0 019.25 16h-7.5A1.75 1.75 0 010 14.25zM5 1.75C5 .784 5.784 0 6.75 0h7.5C15.216 0 16 .784 16 1.75v7.5A1.75 1.75 0 0114.25 11h-7.5A1.75 1.75 0 015 9.25zm1.75-.25a.25.25 0 00-.25.25v7.5c0 .138.112.25.25.25h7.5a.25.25 0 00.25-.25v-7.5a.25.25 0 00-.25-.25z"/></svg>';
var CHECK_SVG = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M13.78 4.22a.75.75 0 010 1.06l-7.25 7.25a.75.75 0 01-1.06 0L2.22 9.28a.751.751 0 011.06-1.06L6 10.94l6.72-6.72a.75.75 0 011.06 0z"/></svg>';

window.copyBlock = function(btn) {
  var pre = btn.nextElementSibling;
  navigator.clipboard.writeText(pre.textContent).then(function() {
    btn.classList.add('copied');
    btn.innerHTML = CHECK_SVG;
    setTimeout(function() { btn.classList.remove('copied'); btn.innerHTML = COPY_SVG; }, 1500);
  });
};

function preBlock(content) {
  return '<div class="pre-wrap"><button class="copy-btn" onclick="copyBlock(this)" title="Copy">' + COPY_SVG + '</button><pre>' + content + '</pre></div>';
}

window.copyReqId = function(ev, btn) {
  ev.preventDefault(); ev.stopPropagation();
  navigator.clipboard.writeText(btn.dataset.id || '').then(function() {
    var was = btn.textContent;
    btn.classList.add('copied');
    btn.textContent = 'copied';
    setTimeout(function() { btn.classList.remove('copied'); btn.textContent = was; }, 1200);
  });
};

// Session-header sid copy — same confirmation grammar as every other
// click-to-copy on the page: the value flashes to a green "copied".
window.copySessSid = function(ev, el) {
  ev.preventDefault(); ev.stopPropagation();
  if (!navigator.clipboard || !el.dataset.sid) return;
  navigator.clipboard.writeText(el.dataset.sid).then(function() {
    var was = el.textContent;
    el.classList.add('copied');
    el.textContent = 'copied';
    setTimeout(function() { el.classList.remove('copied'); el.textContent = was; }, 1200);
  });
};
// Three decimals under a dollar, so the points line up down a column.
function columnCost(n) { return n >= 1 ? fmtCost(n) : n < 0.001 ? '<$0.001' : '$' + n.toFixed(3); }
// What a category is called wherever a reader meets it.
function catName(c) { return c.id === 'messages' ? 'Model calls' : c.label; }
