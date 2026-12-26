import { readFileSync } from "node:fs";
import sansAsset from "../assets/fonts/sans.woff2" with { type: "file" };
import monoAsset from "../assets/fonts/mono.woff2" with { type: "file" };
import houseCss from "./web/house.css" with { type: "text" };
import frameCss from "./web/frame.css" with { type: "text" };
import { CCTRACE_MARK } from "./icons";
import { UI_ICONS } from "./vendor/ui-icons";

// The frame the trace page and the runs page share: one stylesheet
// (tokens, bar, controls, menus), one bar, one theme preference.

/** Both faces are variable and hold Latin; other scripts fall through to the
 * system's. Inline, because a page is one file wherever it is opened. */
const face = (family: string, asset: string) =>
  `@font-face { font-family: "Atkinson Hyperlegible ${family}"; font-weight: 200 800; font-display: block; ` +
  `src: url(data:font/woff2;base64,${readFileSync(asset).toString("base64")}) format("woff2"); }\n`;

export const FRAME_CSS = face("Next", sansAsset) + face("Mono", monoAsset) + houseCss + frameCss;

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
