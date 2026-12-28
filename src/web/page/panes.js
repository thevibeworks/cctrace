// ---- Panes: their width is the reader's ----
// One grip between two panes, everywhere: drag it, or focus it and use the
// arrow keys; double-click gives the width back. The width is a preference,
// kept per pane, and only while there is room for it: the CSS caps every pane
// so what is being read never drops under a usable measure.
const PANES = {
  outline: { v: '--w-outline', min: 180, max: 640, side: 1, name: 'outline' },
  detail: { v: '--w-detail', min: 320, max: 1400, side: -1, name: 'request panel' },
  summary: { v: '--w-summary', min: 200, max: 520, side: 1, name: 'details' },
  insp: { v: '--w-insp', min: 280, max: 1200, side: -1, name: 'inspector' },
};
function gripHtml(id) {
  return '<div class="grip" data-grip="' + id + '" role="separator" aria-orientation="vertical" tabindex="0" aria-label="Resize ' + PANES[id].name + '" title="Resize\n---\n> double-click resets"></div>';
}
function setPane(id, px) {
  const p = PANES[id], root = document.documentElement;
  if (!root || !root.style || !root.style.setProperty) return;
  if (px == null) root.style.removeProperty(p.v);
  else root.style.setProperty(p.v, Math.round(Math.max(p.min, Math.min(p.max, px))) + 'px');
}
function savePane(id) {
  try {
    const v = document.documentElement.style.getPropertyValue(PANES[id].v);
    if (v) localStorage.setItem('cctrace-pane-' + id, String(parseInt(v, 10))); else localStorage.removeItem('cctrace-pane-' + id);
  } catch (_) {}
}
for (const id in PANES) {
  const px = parseInt(localStorage.getItem('cctrace-pane-' + id) || '', 10);
  if (px > 0) setPane(id, px);
}
for (const id of ['outline', 'detail']) {
  const slot = $id('grip-' + id);
  if (slot) slot.outerHTML = gripHtml(id);
}
// The pane a grip belongs to is the visible one on its side.
function gripPane(grip) {
  const p = PANES[grip.dataset.grip];
  let el = grip;
  do { el = p.side > 0 ? el.previousElementSibling : el.nextElementSibling; } while (el && !el.offsetWidth);
  return el;
}
let gripDrag = null;
document.addEventListener('pointerdown', (e) => {
  const grip = e.target && e.target.closest ? e.target.closest('.grip') : null;
  const pane = grip && e.button === 0 ? gripPane(grip) : null;
  if (!pane) return;
  e.preventDefault();
  grip.focus();
  gripDrag = { id: grip.dataset.grip, x: e.clientX, w: pane.offsetWidth };
  document.body.classList.add('resizing');
});
document.addEventListener('pointermove', (e) => {
  if (!gripDrag) return;
  setPane(gripDrag.id, gripDrag.w + (e.clientX - gripDrag.x) * PANES[gripDrag.id].side);
});
function endGrip() {
  if (!gripDrag) return;
  savePane(gripDrag.id);
  gripDrag = null;
  document.body.classList.remove('resizing');
  syncJumps();
}
document.addEventListener('pointerup', endGrip);
document.addEventListener('pointercancel', endGrip);
document.addEventListener('dblclick', (e) => {
  const grip = e.target && e.target.closest ? e.target.closest('.grip') : null;
  if (grip) { setPane(grip.dataset.grip, null); savePane(grip.dataset.grip); }
});
// Capture phase: on a focused grip the arrows are its own, not the page's.
document.addEventListener('keydown', (e) => {
  const grip = e.target && e.target.classList && e.target.classList.contains('grip') ? e.target : null;
  if (!grip || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  const pane = gripPane(grip), id = grip.dataset.grip;
  if (!pane) return;
  e.preventDefault(); e.stopPropagation();
  setPane(id, pane.offsetWidth + (e.key === 'ArrowRight' ? 1 : -1) * PANES[id].side * (e.shiftKey ? 64 : 16));
  savePane(id);
}, true);

// ---- Hover belongs to the pointer ----
// Scrolling moves text under a still pointer. Anything a hover reveals would
// then hop from block to block and look like it follows the reader, so a
// reveal needs the pointer itself to have moved since the last scroll.
let pointAt = '';
document.addEventListener('pointermove', (e) => {
  const at = e.clientX + ',' + e.clientY;
  if (at === pointAt) return; // the browser's own move event after a scroll
  pointAt = at;
  document.body.classList.add('pointing');
});
document.addEventListener('scroll', () => document.body.classList.remove('pointing'), true);

// ---- The jump rail ----
// The places a reader goes back to, in the order they lie in the page, in a
// column of its own beside the text. Every one is also a key, and the key is
// printed on it: the rail is how the keys are learned.
const jumpsEl = $id('jumps');
const JUMPS = [
  ['top', 'arrowUpToLine', 'Top', 'g'],
  ['sys', 'terminal', 'System prompt', 's'],
  ['uprev', 'arrowUp', 'Previous ask', 'K'],
  ['unext', 'arrowDown', 'Next ask', 'J'],
  ['final', 'flag', 'Final answer', 'a'],
  ['err', 'circleX', 'Next error', 'e'],
  ['bottom', 'arrowDownToLine', 'Latest', 'G'],
];
if (jumpsEl) {
  jumpsEl.innerHTML = JUMPS.map(([act, icon, label, key]) =>
    '<button class="jump" data-jump="' + act + '" aria-label="' + label + '" title="' + label + '  ' + key + '">' + UI_ICONS[icon] +
    '<span class="jl">' + label + '</span><span class="jn"></span><kbd>' + key + '</kbd></button>').join('');
  jumpsEl.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-jump]') : null;
    if (b) convoJump(b.dataset.jump);
  });
}
// What a jump can land on. The errors are the lines that wear the word.
const JUMP_SEL = {
  uprev: '.turn.is-ask', unext: '.turn.is-ask',
  final: '.turn.final',
  err: '.turn.mark-err, .turn:has(> .step > .errline, > .step > .fold > summary .w-meta .err)',
};
function syncJumps() {
  if (!jumpsEl || !jumpsEl.querySelectorAll || !convoEl.querySelectorAll || view !== 'session') return;
  const edge = convoEl.getBoundingClientRect().top + 24;
  const tops = (sel) => Array.prototype.map.call(convoEl.querySelectorAll(sel), el => el.getBoundingClientRect().top);
  const asks = tops(JUMP_SEL.uprev), errs = tops(JUMP_SEL.err), finals = tops(JUMP_SEL.final);
  const at = asks.filter(y => y <= edge).length;
  const say = (act, n, off) => {
    const b = jumpsEl.querySelector('[data-jump="' + act + '"]');
    if (!b) return;
    const el = b.querySelector('.jn');
    if (el && el.textContent !== n) el.textContent = n;
    b.disabled = !!off;
  };
  say('uprev', '', !at);
  say('unext', asks.length ? Math.max(1, at) + '/' + asks.length : '', at >= asks.length);
  say('final', '', !finals.length);
  say('err', errs.length ? String(errs.length) : '', !errs.length);
  say('sys', '', !convoEl.querySelector('.setup-fold'));
}
