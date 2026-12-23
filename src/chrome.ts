import frameCss from "./web/frame.css" with { type: "text" };
import { CCTRACE_MARK } from "./icons";
import { UI_ICONS } from "./vendor/ui-icons";

// The frame the trace page and the runs page share: one stylesheet
// (tokens, bar, controls, menus), one bar, one theme preference.

export const FRAME_CSS = frameCss;

/** Runs in <head>, before first paint: a remembered theme must not flash. */
export const PREFS_SCRIPT = `(function () {
  try {
    var t = localStorage.getItem('cctrace-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (_) {}
})()`;

/**
 * The one bar: identity left (`who`), destinations as text tabs, tools right.
 * Every slot is trusted markup built by the caller; nothing wire-derived is
 * passed here (the page scripts fill identity in through escapeHtml).
 */
export function barHtml(slots: { who: string; menu: string; tabs: string; tools: string }): string {
  return `<header id="bar">
    <a class="mark" id="mark" href="/dashboard" aria-label="cctrace: all runs" title="All runs">${CCTRACE_MARK}</a>
    <div class="who">
      <button class="who-btn" id="who-btn" aria-haspopup="true" aria-expanded="false" aria-controls="who-menu">
        ${slots.who}
        ${UI_ICONS.chevronRight}
      </button>
      <div class="menu" id="who-menu">${slots.menu}</div>
    </div>
    <nav class="tabs" aria-label="Views">${slots.tabs}</nav>
    <span class="bar-gap"></span>
    ${slots.tools}
  </header>`;
}

/** A prompt or title as one line of words: no wrapper tags (a pasted block's,
 * a title request's), no line breaks. Inlined into both pages. */
export function promptLine(text: unknown): string {
  return String(text || "").replace(/<\/session>[\s\S]*$/, "").replace(/<\/?[a-z][a-z_-]*( [^<>]*)?>/g, " ")
    .replace(/^\s*#{1,6}\s+/, "").replace(/\s+/g, " ").trim().slice(0, 300);
}
