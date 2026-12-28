// ---- The PEEK (item 12): look at a tool row without opening it ----
// Hovering a collapsed tool row for 250ms opens a popover anchored to
// the row: the tool, what it was given, and the first lines of what
// came back. FIXED position, so nothing under the cursor moves — an
// inline auto-expand shifts the layout out from under the pointer, and
// that fight is exactly what made the two-step read worse. A click
// still expands the fold inline, and an OPEN row never peeks: it is
// already saying it.
const PEEK_DELAY = 250, PEEK_LINES = 12, PEEK_COLS = 160;
if (document.createElement && document.body) {
  const pk = document.createElement('div');
  pk.className = 'peek';
  document.body.appendChild(pk);
  let pkFor = null, pkTimer = 0;
  const hidePeek = () => { clearTimeout(pkTimer); pkFor = null; pk.classList.remove('show'); };
  const peekBody = (det) => {
    const res = det.querySelector('.tool-res .msg-text, .tool-res pre');
    const el = res || det.querySelector('.fold-body .msg-text, .fold-body pre');
    if (!el) return null;
    const lines = String(el.textContent || '').replace(/^\s+/, '').split('\n');
    return {
      label: res ? 'result' : det.classList.contains('fold-sys') ? 'note' : 'input',
      text: lines.slice(0, PEEK_LINES).map(l => l.length > PEEK_COLS ? l.slice(0, PEEK_COLS - 1) + '\u2026' : l).join('\n'),
      more: Math.max(0, lines.length - PEEK_LINES),
    };
  };
  const showPeek = (sm) => {
    const det = sm.parentElement;
    if (!det || det.open || !det.querySelector) return;
    const title = sm.querySelector('.fold-title');
    const hint = sm.querySelector('.fold-hint');
    const b = peekBody(det);
    let h = '<div class="peek-h">' + escapeHtml((title && title.textContent) || 'tool') + '</div>';
    const hv = hint && hint.textContent ? String(hint.textContent) : '';
    if (hv) h += '<div class="peek-in">' + escapeHtml(hv.length > 400 ? hv.slice(0, 399) + '\u2026' : hv) + '</div>';
    if (b && b.text.trim()) {
      h += '<div class="peek-l">' + escapeHtml(b.label) + '</div>' +
        '<pre class="peek-b">' + escapeHtml(b.text) + '</pre>';
      if (b.more) h += '<div class="peek-more">+' + b.more.toLocaleString() + ' more lines </div>';
    }
    pk.innerHTML = h;
    pk.classList.add('show');
    pk.style.left = '0px';
    pk.style.top = '0px';
    const r = sm.getBoundingClientRect();
    const w = pk.offsetWidth, ht = pk.offsetHeight;
    let y = r.bottom + 6;
    if (y + ht > window.innerHeight - 8) y = Math.max(8, r.top - ht - 6);
    pk.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 12)) + 'px';
    pk.style.top = y + 'px';
  };
  document.addEventListener('mouseover', (e) => {
    // The numbers at a line's right edge have their own tip.
    const sm = e.target && e.target.closest && !e.target.closest('.w-meta') ? e.target.closest('summary[data-peek]') : null;
    if (sm === pkFor) return;
    clearTimeout(pkTimer);
    pk.classList.remove('show');
    pkFor = sm;
    if (!sm || (sm.parentElement && sm.parentElement.open)) { pkFor = null; return; }
    pkTimer = setTimeout(() => { if (pkFor === sm) showPeek(sm); }, PEEK_DELAY);
  });
  document.addEventListener('mouseout', (e) => {
    if (!pkFor) return;
    const to = e.relatedTarget;
    if (to && to.closest && to.closest('summary[data-peek]') === pkFor) return;
    hidePeek();
  });
  document.addEventListener('click', hidePeek, true);
  document.addEventListener('scroll', hidePeek, true);
}

// ---- The LIGHTBOX (item 15): the image, fit to the viewport ----
// Clicking a rendered image opens it over the page; Esc or a click
// outside closes it; the arrows walk the images of the same block, so a
// Read that returned five screenshots reads as five, not as one and a
// hunt. The key handler binds in the CAPTURE phase so Esc closes the
// overlay before the page's own Esc chain gets it.
if (document.createElement && document.body) {
  const lbx = document.createElement('div');
  lbx.className = 'lbx';
  lbx.innerHTML = '<img alt=""><div class="lbx-n"></div>';
  document.body.appendChild(lbx);
  const lbxImg = lbx.querySelector('img');
  const lbxN = lbx.querySelector('.lbx-n');
  let lbxGroup = [], lbxAt = 0;
  const lbxPaint = () => {
    const el = lbxGroup[lbxAt];
    if (!el) return;
    lbxImg.src = el.getAttribute('src');
    lbxImg.alt = el.getAttribute('alt') || '';
    lbxN.textContent = lbxGroup.length > 1 ? (lbxAt + 1) + ' / ' + lbxGroup.length + '  \u2190 \u2192  esc' : 'esc';
  };
  const lbxOpen = (img) => {
    const wrap = img.closest ? img.closest('.msg-imgwrap') : null;
    lbxGroup = wrap && wrap.querySelectorAll
      ? Array.prototype.slice.call(wrap.querySelectorAll('img.msg-img'))
      : [img];
    lbxAt = Math.max(0, lbxGroup.indexOf(img));
    lbxPaint();
    lbx.classList.add('show');
  };
  const lbxClose = () => { lbx.classList.remove('show'); lbxImg.removeAttribute('src'); lbxGroup = []; };
  const lbxStep = (d) => {
    if (lbxGroup.length < 2) return;
    lbxAt = (lbxAt + d + lbxGroup.length) % lbxGroup.length;
    lbxPaint();
  };
  document.addEventListener('click', (e) => {
    const img = e.target && e.target.closest ? e.target.closest('img.msg-img') : null;
    if (img) { e.preventDefault(); lbxOpen(img); return; }
    if (lbx.classList.contains('show') && e.target !== lbxImg) lbxClose();
  });
  document.addEventListener('keydown', (e) => {
    if (!lbx.classList.contains('show')) return;
    if (e.key === 'Escape') { lbxClose(); e.stopPropagation(); e.preventDefault(); return; }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      lbxStep(e.key === 'ArrowRight' ? 1 : -1);
      e.stopPropagation();
      e.preventDefault();
    }
  }, true);
}
