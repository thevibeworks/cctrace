// ---- Find in session ----
// While there are words in the field, the outline's place holds what they
// were found in: one row per part of the conversation, with its address,
// whose words they are and the words around the match. The reader sees where
// to go before going. What the client puts into every session (the system
// prompt, tool descriptions, instructions) matches nearly any word, so it
// stands last. A jump opens exactly the folds that hold the text, which the
// browser's own search cannot do.
const sfindEl = $id('sfind');
const sfindCount = $id('sfind-count');
const findsEl = $id('finds');
let sfindIdx = -1, sfindList = [], sfindTimer = 0;

function sfindWords() { return ((sfindEl && sfindEl.value) || '').trim().toLowerCase(); }

// The text of a part as its reader sees it: no button labels.
function sfindText(node) {
  if (!document.createTreeWalker) return node.textContent || '';
  const walk = document.createTreeWalker(node, 4 /* text */);
  let out = '';
  while (walk.nextNode()) {
    const up = walk.currentNode.parentElement;
    if (up && !up.closest('button, .addr')) out += walk.currentNode.data + ' ';
  }
  return out;
}
function sfindKind(node) {
  const is = (c) => node.classList.contains(c);
  if (is('is-ask') || is('is-said')) return 'you';
  if (is('setup')) return 'setup';
  if (is('turn-assistant')) return is('final') ? 'answer' : '';
  return 'injected';
}
function sfindSearch() {
  const q = sfindWords();
  const hits = [];
  if (q) for (const node of convoEl.children || []) {
    const text = sfindText(node).replace(/\s+/g, ' ');
    const low = text.toLowerCase();
    const at = low.indexOf(q);
    if (at < 0) continue;
    let n = 0;
    for (let i = at; i >= 0; i = low.indexOf(q, i + q.length)) n++;
    const addr = node.querySelector('.addr');
    hits.push({ node, kind: sfindKind(node), n, addr: addr ? addr.textContent.trim() : '',
      before: (at > 36 ? '…' : '') + text.slice(Math.max(0, at - 36), at), match: text.slice(at, at + q.length), after: text.slice(at + q.length, at + q.length + 160) });
  }
  const last = (h) => (h.kind === 'setup' || h.kind === 'injected' ? 1 : 0);
  return hits.map((h, i) => [h, i]).sort((a, b) => last(a[0]) - last(b[0]) || a[1] - b[1]).map(x => x[0]);
}
// The other threads are not on the page. Their words are in the session.
function sfindElsewhere(q) {
  const out = [];
  const has = (v, d) => (typeof v === 'string' ? v.toLowerCase().includes(q) : d < 6 && v && typeof v === 'object' && Object.values(v).some(x => has(x, d + 1)));
  for (const t of getThreads()) {
    if (t.key === sessionSelKey) continue;
    const n = (t.turns || []).filter(x => has(x.blocks, 0)).length;
    if (n) out.push({ t, n });
  }
  return out;
}

function sfindShow() {
  const total = sfindList.length;
  sfindCount.textContent = !sfindWords() ? '' : !total ? 'no match' : sfindIdx >= 0 ? (sfindIdx + 1) + ' of ' + total : plural(total, 'place');
}
function sfindDraw() {
  const q = sfindWords();
  document.body.classList.toggle('finding', !!q);
  if (!findsEl) return;
  if (!q) { findsEl.innerHTML = ''; return; }
  const rows = sfindList.map((h, i) => '<button class="fhit' + (h.kind === 'you' ? ' fhit-you' : '') + (i === sfindIdx ? ' cur' : '') + '" data-hit="' + i + '">' +
    '<span class="fh-at"><b>' + escapeHtml(h.addr) + '</b>' + (h.kind ? '<span>' + ({ you: 'you', answer: 'answer', setup: 'setup', injected: 'harness' })[h.kind] + '</span>' : '') +
    (h.n > 1 ? '<span class="fh-n">' + h.n + '×</span>' : '') + '</span>' +
    '<span class="fh-text">' + escapeHtml(h.before) + '<mark>' + escapeHtml(h.match) + '</mark>' + escapeHtml(h.after) + '</span></button>');
  const chats = getThreads().filter(t => t.kind === 'chat').length;
  const others = sfindElsewhere(q).map(o => '<a class="fhit" href="' + threadHash(o.t.key) + '"><span class="fh-at"><span>' + plural(o.n, 'place') + ' in</span></span><span class="fh-text">' + escapeHtml(threadName(o.t, chats)) + '</span></a>');
  findsEl.innerHTML = '<div class="finds-head"><span>' + (sfindList.length ? plural(sfindList.length, 'place') : 'Not in this thread') + '</span><button class="btn" data-hit="clear">clear</button></div>' +
    rows.join('') + (others.length ? '<div class="finds-head"><span>Other threads</span></div>' + others.join('') : '');
}
// The words themselves are marked in the text, without touching the page.
function sfindLight() {
  if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
  CSS.highlights.delete('find');
  const q = sfindWords();
  if (!q) return;
  const ranges = [];
  const walk = document.createTreeWalker(convoEl, 4 /* text */);
  while (walk.nextNode() && ranges.length < 2000) {
    const low = walk.currentNode.data.toLowerCase();
    for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, i + q.length)) {
      const r = new Range();
      r.setStart(walk.currentNode, i); r.setEnd(walk.currentNode, i + q.length);
      ranges.push(r);
    }
  }
  CSS.highlights.set('find', new Highlight(...ranges));
}
function sfindRun() {
  clearTimeout(sfindTimer);
  sfindIdx = -1;
  sfindList = sfindSearch();
  sfindShow(); sfindDraw(); sfindLight();
}
// The conversation was drawn again: the same words, the new nodes.
function sfindAgain() {
  if (!sfindWords()) return;
  const at = sfindIdx;
  sfindList = sfindSearch();
  sfindIdx = Math.min(at, sfindList.length - 1);
  sfindShow(); sfindDraw(); sfindLight();
}
function sfindGo(i) {
  if (!sfindList.length) return;
  sfindIdx = (i % sfindList.length + sfindList.length) % sfindList.length;
  const q = sfindWords();
  const node = sfindList[sfindIdx].node;
  for (const d of node.querySelectorAll('details')) if (!d.open && sfindText(d).toLowerCase().includes(q)) d.open = true;
  for (const box of node.querySelectorAll('.msg-box:not(.open)')) {
    const more = box.querySelector(':scope > .msg-box-h > .msg-box-x');
    if (more && sfindText(box).toLowerCase().includes(q)) window.toggleBox(more);
  }
  // On the words, not on the top of a long part.
  let to = node;
  const walk = document.createTreeWalker(node, 4 /* text */);
  while (walk.nextNode()) {
    const up = walk.currentNode.parentElement;
    if (walk.currentNode.data.toLowerCase().includes(q) && up && up.offsetParent && !up.closest('button, .addr')) { to = up; break; }
  }
  to.scrollIntoView({ block: 'center' });
  sfindShow();
  if (findsEl) for (const b of findsEl.querySelectorAll('[data-hit]')) {
    const on = b.dataset.hit === String(sfindIdx);
    b.classList.toggle('cur', on);
    if (on) b.scrollIntoView({ block: 'nearest' });
  }
}
function sfindClear() { sfindEl.value = ''; sfindRun(); }

if (sfindEl) {
  sfindEl.addEventListener('input', () => { clearTimeout(sfindTimer); sfindTimer = setTimeout(sfindRun, 160); });
  sfindEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(sfindTimer);
      if (sfindTimer && sfindIdx < 0) sfindRun();
      sfindGo(sfindIdx < 0 ? (e.shiftKey ? -1 : 0) : sfindIdx + (e.shiftKey ? -1 : 1));
      e.preventDefault();
    } else if (e.key === 'Escape') {
      if (sfindEl.value) sfindClear(); else sfindEl.blur();
      e.stopPropagation();
    }
  });
}
if (findsEl) findsEl.addEventListener('click', (e) => {
  const b = e.target.closest('[data-hit]');
  if (!b) return;
  if (b.dataset.hit === 'clear') sfindClear(); else sfindGo(+b.dataset.hit);
});
