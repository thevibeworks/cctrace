// ---- Select-to-purge ----
// The web face of "cctrace purge", but by hand-picked request: enter
// selection mode, click rows (or "all shown" with a filter active),
// purge. The server deletes the pairs from memory AND rewrites the
// backing .jsonl file(s) — a privacy tool, so it confirms first and
// reports what could not be rewritten. Snapshots have no server to
// delete from; the button hides there.
const selectToggle = document.getElementById('select-toggle');
const selCount = document.getElementById('sel-count');
const selShown = document.getElementById('sel-shown');
const selNone = document.getElementById('sel-none');
const selPurge = document.getElementById('sel-purge');
function updateSelBar() {
  if (!selMode) return;
  selCount.textContent = selIds.size + ' selected';
  selPurge.disabled = selIds.size === 0;
  selPurge.textContent = selIds.size ? 'purge ' + selIds.size : 'purge';
}
function setSelMode(on) {
  selMode = on;
  if (!on) selIds.clear();
  document.body.classList.toggle('selecting', on);
  selectToggle.classList.toggle('active', on);
  render();
  updateSelBar();
}
selectToggle.onclick = () => setSelMode(!selMode);
selNone.onclick = () => { selIds.clear(); render(); updateSelBar(); };
selShown.onclick = () => {
  for (const p of visibleList()) selIds.add(p.id);
  render();
  updateSelBar();
};
// Row clicks toggle selection instead of navigating (capture phase so
// the row's anchor never fires).
pairsEl.addEventListener('click', (e) => {
  if (!selMode) return;
  const row = e.target && e.target.closest ? e.target.closest('.pair') : null;
  if (!row || !row.dataset.id) return;
  e.preventDefault();
  e.stopPropagation();
  if (selIds.has(row.dataset.id)) selIds.delete(row.dataset.id);
  else selIds.add(row.dataset.id);
  row.classList.toggle('sel', selIds.has(row.dataset.id));
  updateSelBar();
}, true);
selPurge.onclick = () => {
  const n = selIds.size;
  if (!n) return;
  if (!confirm('Purge ' + n + ' request' + (n === 1 ? '' : 's') + ' from the trace?\n\n' +
    'This deletes them from the page AND rewrites the .jsonl trace file(s). There is no undo.')) return;
  fetch('/api/purge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: Array.from(selIds) }),
  }).then(r => r.json().then(res => ({ ok: r.ok, res })))
    .then(({ ok, res }) => {
      if (!ok) { alert('purge failed: ' + (res.error || 'server error')); return; }
      // The 'purged' broadcast removes the rows on every connected page,
      // this one included. Only surface what did NOT fully happen.
      if (res.skippedFiles && res.skippedFiles.length) {
        alert('Purged from the page, but these file(s) could not be rewritten (live writer or archive changed mid-flight):\n' +
          res.skippedFiles.join('\n') + '\n\nRe-run the purge, or use: cctrace purge');
      }
    })
    .catch(e => alert('purge failed: ' + e));
};
if (IS_SNAPSHOT) selectToggle.style.display = 'none';

// The filters are in the URL, so a filtered list can be sent, reloaded and
// gone back to.
function requestsHash() {
  const q = new URLSearchParams();
  if (filter) q.set('q', filter);
  if (activeCat !== 'all') q.set('cat', activeCat);
  const s = q.toString();
  return '#/requests' + (s ? '?' + s : '');
}
function readRequestFilters(h) {
  const at = h.indexOf('?');
  if (at < 0) return;
  const q = new URLSearchParams(h.slice(at + 1));
  filter = filterEl.value = q.get('q') || '';
  activeCat = CAT_BY_ID[q.get('cat')] ? q.get('cat') : 'all';
  requestsDirty = true;
}
function filtersChanged() {
  if (view === 'requests' && !detailId) history.replaceState(null, '', requestsHash());
  render();
  refreshDetailNav();
}
function clearRequestFilters() {
  filter = filterEl.value = '';
  activeCat = 'all';
  filtersChanged();
}
wireStrip(catsEl);
filterEl.oninput = () => { filter = filterEl.value; filtersChanged(); };
bgToggle.onclick = () => {
  showBackground = !showBackground;
  try { localStorage.setItem('cctrace-background', showBackground ? '1' : '0'); } catch (_) {}
  if (!showBackground && BACKGROUND[activeCat]) activeCat = 'all';
  filtersChanged();
};
priorToggle.onclick = () => {
  showPrior = !showPrior;
  priorToggle.classList.toggle('active', showPrior);
  render();
  refreshDetailNav();
};
autoScrollBtn.onclick = () => {
  autoScroll = !autoScroll;
  autoScrollBtn.classList.toggle('active', autoScroll);
};
clearBtn.onclick = () => {
  pairs.length = 0;
  sessionRevision++;
  pairIdx = { n: -1, map: null };
  detailOriginal = null;
  lastModelPair = null;
  activeCat = 'all';
  sessionCache = { key: '', threads: [] };
  convoKey = null;
  tailPill.classList.remove('show');
  if (replay.active) exitReplay();
  stepId = null;
  if (detailId) closeEvidence();
  render();
};
