// ---- The filter strip ----
// One row of values you can filter by, scrolling sideways when there are more
// than fit. Loaded by both pages (docs/design/filtering.md). The caller draws
// the chips; this gives a row of them its manners: the wheel scrolls it, its
// ends fade while there is more, the arrow keys walk it, and the chosen chip
// is never out of sight.
function stripEdges(el) {
  if (!el.classList || !(el.clientWidth > 0)) return;
  el.classList.toggle('more-l', el.scrollLeft > 2);
  el.classList.toggle('more-r', el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
}
function wireStrip(el) {
  if (!el || !el.addEventListener) return;
  el.addEventListener('scroll', function () { stripEdges(el); });
  el.addEventListener('wheel', function (e) {
    if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    e.preventDefault();
    el.scrollLeft += e.deltaY;
  }, { passive: false });
  el.addEventListener('keydown', function (e) {
    var dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    var chips = Array.prototype.slice.call(el.querySelectorAll('button'));
    var next = chips[chips.indexOf(document.activeElement) + dir];
    e.preventDefault(); e.stopPropagation();
    if (next) { next.focus(); next.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  });
  if (typeof ResizeObserver === 'function') new ResizeObserver(function () { stripEdges(el); }).observe(el);
}
// After a redraw: keep the scroll where it was, but show the chosen chip.
function settleStrip(el, left) {
  if (left != null) el.scrollLeft = left;
  var on = el.querySelector && el.querySelector('[aria-pressed="true"]:not(.strip-all)');
  if (on && on.getBoundingClientRect && el.getBoundingClientRect) {
    var a = on.getBoundingClientRect(), b = el.getBoundingClientRect();
    if (a.left < b.left + 24) el.scrollLeft -= b.left + 60 - a.left;
    else if (a.right > b.right - 24) el.scrollLeft += a.right - b.right + 60;
  }
  stripEdges(el);
}
