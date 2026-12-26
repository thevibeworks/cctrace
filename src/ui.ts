import type { TracePair } from "./types";
import { CATEGORIES, categorizeUrl } from "./categorize";
import { fmtUs, streamRate, originReportedMs, localUs, chunkLabel, timingSection } from "./perf-view";
import { clientLabel, wireTables } from "./clients";
import { CLIENT_ICONS } from "./icons";
import { UI_ICONS } from "./vendor/ui-icons";
import { FRAME_CSS, PREFS_SCRIPT, barHtml, promptLine } from "./chrome";
import {
  parseSse,
  fmtCompact,
  fmtBytes,
  fmtMs,
  extractLatency,
  extractSizes,
  shortModel,
  extractMessageInfo,
  extractCallInfo,
  extractSessionId,
  extractTokenCount,
  extractUsageInfo,
  assembleAssistant,
  summarizePair,
  hasCacheControl,
  summarizeCache,
  extractEffort,
} from "./summarize";
import {
  wireDialect,
  openaiInput,
  openaiCompleted,
  openaiBlocks,
  normalizeOpenaiTurns,
  openaiSystemText,
  openaiTools,
  openaiFirstUserText,
  extractOpenaiInfo,
} from "./dialects/openai";
import {
  firstUserText,
  threadSig,
  normalizeTurns,
  turnContentSig,
  buildToolResultIndex,
  responseBlocks,
  responseMessageId,
  threadPrevId,
  pairIndex,
  buildSession,
  threadEpochs,
  turnSnippet,
  mainThread,
  toolPreview,
  wsPath,
  wsRelText,
  cwdFromText,
  harnessPrompt,
  harnessTurnKind,
  firstPromptOfPair,
  harnessNoteKind,
  harnessNoteHead,
  harnessNotes,
  harnessNoteLine,
  memoryOp,
  continuationSummaryTurn,
  loopTurns,
  threadTimeSplit,
  isSpawnTool,
  escHtml,
  diffHunk,
  richToolBody,
} from "./session";
import { modelPricing, modelWindow, pairRates, pairCost, fmtCost, costTitle } from "./pricing";
import { stepCost, threadCostSplit, costEvents, usagePolls } from "./cost";
import {
  CTX_CATS,
  CTX_IMG_EST,
  estTokens,
  ctxTextCat,
  ctxBlockTokens,
  ctxEnvelope,
  ctxNormalizeTurns,
  ctxSnippet,
  ctxKeeperPair,
  ctxOpenaiCut,
  ctxEffectiveBody,
  ctxThreadBody,
  ctxSumTurns,
  ctxThreadDelta,
  ctxThreadComposition,
  contextComposition,
  contextItems,
  ctxGroupOf,
  contextGraph,
  ctxFlameTree,
  ctxFlameFind,
  ctxFlameLayout,
  ctxFlameDefault,
  contextTimeline,
  ctxInjectLabel,
  ctxAggregateTurns,
  ctxWindowTurns,
  ctxTurnSig,
  ctxOriginTurn,
  ctxCarrySpan,
  trajectoryRecords,
  trajectoryAtLevel,
  trajLabel,
  trajResultPreview,
} from "./context";
import stateJs from "./web/page/state.js" with { type: "text" };
import frameJs from "./web/page/frame.js" with { type: "text" };
import liveJs from "./web/page/live.js" with { type: "text" };
import formatJs from "./web/page/format.js" with { type: "text" };
import requestsJs from "./web/page/requests.js" with { type: "text" };
import routeJs from "./web/page/route.js" with { type: "text" };
import detailJs from "./web/page/detail.js" with { type: "text" };
import sessionJs from "./web/page/session.js" with { type: "text" };
import hoverJs from "./web/page/hover.js" with { type: "text" };
import outlineJs from "./web/page/outline.js" with { type: "text" };
import convoJs from "./web/page/convo.js" with { type: "text" };
import contextJs from "./web/page/context.js" with { type: "text" };
import replayJs from "./web/page/replay.js" with { type: "text" };
import controlsJs from "./web/page/controls.js" with { type: "text" };
import pulseJs from "./web/page/pulse.js" with { type: "text" };
import pageCss from "./web/page.css" with { type: "text" };
import markedSrc from "./vendor/marked.umd.js" with { type: "text" };
import {
  pairStartMs,
  pairEndMs,
  isTurnPair,
  replayEvents,
  replaySpan,
  visibleAt,
  nextBoundary,
  prevBoundary,
  anchorAt,
  nextTick,
  sliceWindow,
  stepOutcome,
  sessionLanes,
  soFar,
  axisTicks,
  mergeBusy,
  timeScale,
  scaleX,
  scaleT,
  threadExtent,
  beatAt,
  chaptersOf,
} from "./replay";

// The trace page: one self-contained HTML file. This module assembles it from
// the frame (src/chrome.ts), the stylesheet and script files in src/web/, and
// the pure functions they call. The same page serves live runs (WebSocket),
// saved traces (cctrace view) and offline snapshots (__PAIRS__).

// The favicon cannot read the page's custom properties, so it carries the
// same clay with the ink flipped by its own media query.
const FAVICON_HREF = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><style>@media(prefers-color-scheme:dark){.ink{stroke:#f0efec}}</style><g fill="none" stroke-linecap="round"><path stroke="#d97757" stroke-width="30" d="M270.75 175.6A125 125 0 1 0 270.75 336.4"/><path stroke="#d97757" stroke-width="30" d="M395.75 175.6A125 125 0 1 0 395.75 336.4"/><line class="ink" stroke="#0b0b0b" stroke-width="12" x1="258" y1="256" x2="448" y2="256"/><circle fill="#d97757" stroke="none" cx="448" cy="256" r="20"/></g></svg>`,
);

/** Run identity shown in the page header. All fields optional: `cctrace view`
 * rebuilds from a saved trace where the original cwd is unknown. */
export interface PageMeta {
  /** Project name — basename of the directory cctrace ran in. */
  project?: string;
  /** Full path of that directory (tooltip). */
  projectPath?: string;
  /** Basename of the trace file behind this page (live log or view source). */
  traceFile?: string;
  /** That file's path — relative to the project dir for a legacy ./.cctrace
   * trace, absolute into the store otherwise — the header title's
   * click-to-copy value, ready for `cctrace view`. */
  traceRelPath?: string;
  /** CLI being traced: claude | codex | grok. */
  client?: string;
  /** Trace size — the decoded .jsonl bytes — at render time (snapshots/
   * view exports); live pages get the growing number over the WebSocket. */
  traceBytes?: number;
  /** What the trace occupies on disk when that differs from traceBytes: an
   * archived (.zst/.gz) source. The chip shows the trace, the tip the disk. */
  traceDiskBytes?: number;
  /** "view" when the page serves a saved trace (cctrace view) — the UI
   * reads as a document (no live/offline framing, opens at the top). */
  mode?: string;
  liveBodies?: "folded" | "full";
  /** The page holds the newest slice of a budgeted read, not the whole
   * trace — the header must say so (a silent 78% drop once shipped).
   * Shape mirrors ViewResult.truncated in src/view.ts. */
  truncated?: { droppedLines: number; droppedBytes: number; keptBytes: number; olderFiles?: number };
  /** The page holds the WHOLE session with its request bodies folded to
   * stubs (src/fold.ts) — nothing was dropped, so the chip reports what
   * was put away rather than what is missing. Mutually exclusive with
   * `truncated`. Shape mirrors ViewResult.folded in src/view.ts. */
  folded?: { superseded: number; budgeted: number; foldedBytes: number; keptBytes: number; olderFiles?: number };
  /** The session's generated name (`cctrace title`), when one exists. */
  sessionTitle?: string;
  /** cctrace version that produced this page/snapshot. */
  version?: string;
  /** Newer version known from the update check, if any. */
  latestVersion?: string;
  /** models.dev pricing catalog (src/pricing-catalog.ts) for cost chips. */
  pricing?: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }>;
}

// ---- What the page script is given ----
// Pure functions, unit-tested in their own modules, shipped to the page by
// toString() (which is why the binary is never built with --minify). The
// page files in src/web/page/ call them by name.
const PAGE_FUNCTIONS: Array<(...args: never[]) => unknown> = [
  parseSse, fmtCompact, fmtBytes, fmtMs, extractLatency, extractSizes,
  fmtUs, streamRate, originReportedMs, localUs, chunkLabel, timingSection,
  shortModel, extractMessageInfo, extractCallInfo, extractSessionId, wireDialect, openaiInput,
  openaiCompleted, openaiBlocks, normalizeOpenaiTurns, openaiSystemText, openaiTools, openaiFirstUserText,
  extractOpenaiInfo, extractTokenCount, extractUsageInfo, assembleAssistant, hasCacheControl, summarizeCache,
  extractEffort, summarizePair, modelPricing, pairRates, modelWindow, pairCost,
  fmtCost, costTitle, stepCost, threadCostSplit, costEvents, usagePolls,
  estTokens, ctxTextCat, ctxBlockTokens, ctxEnvelope, ctxNormalizeTurns, ctxSnippet,
  ctxKeeperPair, ctxOpenaiCut, ctxEffectiveBody, ctxThreadBody, ctxSumTurns, ctxThreadDelta,
  ctxThreadComposition, contextComposition, contextItems, ctxGroupOf, contextGraph, ctxFlameTree,
  ctxFlameFind, ctxFlameLayout, ctxFlameDefault, contextTimeline, ctxInjectLabel, ctxAggregateTurns,
  ctxWindowTurns, ctxTurnSig, ctxOriginTurn, ctxCarrySpan, trajectoryRecords, trajectoryAtLevel,
  trajLabel, trajResultPreview, pairStartMs, pairEndMs, isTurnPair, replayEvents,
  replaySpan, visibleAt, nextBoundary, prevBoundary, sliceWindow, anchorAt,
  nextTick, isSpawnTool, stepOutcome, sessionLanes, soFar, axisTicks,
  mergeBusy, timeScale, scaleX, scaleT, threadExtent, beatAt,
  chaptersOf, firstUserText, threadSig, normalizeTurns, turnContentSig, buildToolResultIndex,
  responseBlocks, responseMessageId, threadPrevId, pairIndex, threadEpochs, turnSnippet,
  buildSession, mainThread, toolPreview, wsPath, wsRelText, cwdFromText,
  harnessPrompt, harnessTurnKind, firstPromptOfPair, harnessNoteKind, harnessNoteHead, harnessNotes,
  harnessNoteLine, memoryOp, continuationSummaryTurn, loopTurns, threadTimeSplit, escHtml,
  diffHunk, richToolBody, clientLabel, promptLine,
];

// Order matters: these share ONE script scope, and top-level statements run
// as the page loads (state first, boot last).
const PAGE_SCRIPT = [
  stateJs, frameJs, liveJs, formatJs, requestsJs, routeJs, detailJs, sessionJs, hoverJs, outlineJs, convoJs, contextJs, replayJs, controlsJs, pulseJs,
].join("\n");

function pageData(meta: PageMeta): string {
  return [
    ["UI_ICONS", JSON.stringify(UI_ICONS)],
    ["CLIENT_ICONS", jsonForScript(CLIENT_ICONS)],
    ["META", jsonForScript(meta)],
    ["CATS", JSON.stringify(CATEGORIES)],
    ["CLIENT_WIRE", jsonForScript(wireTables())],
    ["CTX_CATS", JSON.stringify(CTX_CATS)],
    ["CTX_IMG_EST", JSON.stringify(CTX_IMG_EST)],
    ["categorize", categorizeUrl.toString()],
  ].map(([name, value]) => "const " + name + " = " + value + ";").join("\n") +
    "\n" + PAGE_FUNCTIONS.map((f) => f.toString()).join("\n");
}

/** The page's own markup, inside the shared frame. Ids are the contract with
 * the scripts in src/web/page/. */
function shellHtml(): string {
  const bar = barHtml({
    who: `<span class="runid" id="ctx"></span><span class="status disconnected" id="status">offline</span>`,
    menu: `<div id="who-facts"></div><div id="inst"></div><hr><a class="mi" id="dash-link" href="/dashboard" hidden><span class="mi-l">All runs</span><span class="mi-r">every live and recorded run</span></a>`,
    tabs: `<button class="tab" id="tab-session">Session</button>
      <button class="tab" id="tab-context">Context</button>
      <button class="tab" id="tab-requests">Requests</button>
      <a class="tab" id="tab-runs" href="/dashboard" hidden>Runs</a>`,
    tools: `<span id="trunc"></span>
    <span class="totals" id="stats"></span>
    <span id="tb-find">
      <input type="text" class="field" id="sfind" aria-label="Find in session" placeholder="Find" title="Find in this session (/)&#10;Opens the folds that hold the text.&#10;---&#10;&gt; Enter next, Shift+Enter previous, Esc clears">
      <span id="sfind-count"></span>
    </span>
    <button class="btn" id="replay-toggle" aria-pressed="false" title="Replay&#10;Step through the run as it happened. The tape opens to its full lanes and the page shows only what had landed by the playhead.&#10;---&#10;&gt; arrows step, Space plays, drag scrubs, shift+drag selects a slice">${UI_ICONS.play}<span>Replay</span></button>
    <div class="menu-right" id="act-wrap">
      <button class="icon-btn" id="actions-toggle" aria-label="More" aria-haspopup="true" aria-expanded="false" aria-controls="act-menu">${UI_ICONS.ellipsis}</button>
      <div class="menu" id="act-menu">
        <button class="mi" id="theme-toggle"></button>
        <button class="mi" id="mask-toggle"></button>
        <div id="mask-keys"></div>
        <button class="mi" id="focus-toggle" aria-pressed="false"><span class="mi-l">Focus on reading</span><span class="mi-r mono">f</span></button>
        <button class="mi" id="keys-toggle"><span class="mi-l">Keyboard</span><span class="mi-r mono">?</span></button>
        <div id="act-run"></div>
        <hr>
        <div class="menu-foot"><span id="ver"></span><a href="https://github.com/thevibeworks/cctrace" target="_blank" rel="noopener">GitHub</a></div>
      </div>
    </div>`,
  });
  return `${bar}
  <h1 class="sr" id="page-title">Session</h1>
  <!-- The loading shell: markup, not a render. It sits BEFORE the data
       script, so the browser paints the frame while a hundred megabytes of
       trace are still parsing or streaming. Boot removes it. -->
  <div id="boot" role="status" aria-live="polite">
    <div id="boot-n">Loading trace</div>
    <div class="boot-rows">${'<span class="boot-row"></span>'.repeat(18)}</div>
  </div>
  <div id="notice" role="status" hidden></div>
  <div id="views">
    <section id="session-view" aria-label="Session">
      <div id="replay-bar">
        <div id="rp-lanes" data-depth="map">
          <div id="rp-gut"></div>
          <div id="rp-scroll">
            <div id="rp-lanes-track">
              <div id="rp-axis"></div>
              <div id="rp-rules"></div>
              <div id="rp-lanes-body"></div>
              <div id="rp-breaks"></div>
              <div id="rp-veil"></div>
              <div id="rp-slice"></div>
              <div id="rp-handle"></div>
              <div id="rp-read"></div>
            </div>
          </div>
        </div>
        <div class="rp-transport">
          <button class="icon-btn" id="rp-restart" title="Start of this session (Home)" aria-label="Jump to start">${UI_ICONS.skipBack}</button>
          <button class="icon-btn" id="rp-play" title="Play or pause (Space)&#10;Waits longer than 2s are cut to 2s." aria-label="Play or pause">${UI_ICONS.play}</button>
          <button class="icon-btn" id="rp-end" title="End of the tape (End)&#10;On a live run that is the live edge; replay follows it from there." aria-label="Jump to end">${UI_ICONS.skipForward}</button>
          <span class="rp-speeds">
            <button class="btn rp-speed active" data-speed="1">1x</button>
            <button class="btn rp-speed" data-speed="2">2x</button>
            <button class="btn rp-speed" data-speed="8">8x</button>
            <button class="btn rp-speed" data-speed="60">60x</button>
          </span>
          <span id="rp-time">0:00 / 0:00</span>
          <span id="rp-slice-chip"></span>
          <span id="rp-live"></span>
          <button class="btn" id="rp-exit"></button>
        </div>
      </div>
      <div id="session-main">
        <button id="threads-dismiss" aria-label="Close outline" tabindex="-1"></button>
        <aside id="threads" aria-label="Outline"></aside>
        <div id="reading">
          <div id="session-heading">
            <button class="icon-btn" id="threads-toggle" aria-label="Hide outline" aria-controls="threads" aria-expanded="true">${UI_ICONS.listTree}</button>
            <a class="btn" id="thread-parent" hidden></a>
            <select class="field" id="thread-jump" aria-label="Thread"></select>
            <div class="facts" id="session-chips" role="group" aria-label="Session totals" tabindex="0"></div>
          </div>
          <main id="convo"></main>
          <button id="tail-pill">New activity</button>
        </div>
      </div>
    </section>
    <section id="context-view" aria-label="Context"></section>
    <section id="requests-view" aria-label="Requests">
      <div class="band" id="toolbar">
        <input type="text" class="field" id="filter" aria-label="Filter requests" placeholder="Filter requests" title="Filter requests (/)&#10;Matches the url, status, headers and bodies.">
        <div id="cats" role="group" aria-label="Category"></div>
        <span class="band-gap"></span>
        <button class="btn" id="bg-toggle" aria-pressed="false"></button>
        <button class="btn active" id="prior-toggle" title="Earlier runs&#10;Requests merged from earlier runs of this same session.">earlier runs</button>
        <button class="btn" id="select-toggle" title="Select to purge&#10;Pick requests to delete from the trace file. Removal is permanent.&#10;---&#10;&gt; Esc leaves selection">select</button>
        <span id="sel-actions">
          <span id="sel-count"></span>
          <button class="btn" id="sel-shown" title="Selects every request currently listed. Filter first.">all shown</button>
          <button class="btn" id="sel-none">none</button>
          <button class="btn" id="sel-purge" title="Purge selected&#10;Removes the requests from the page AND rewrites the trace file. There is no undo.">purge</button>
        </span>
        <button class="btn active" id="autoscroll" title="Stay at the newest request as it arrives">tail</button>
        <button class="btn" id="clear" title="Empties this page only. The trace file is untouched.">clear</button>
      </div>
      <main id="pairs"><div class="empty" role="status">Loading trace</div></main>
    </section>
    <aside id="detail" aria-label="Request"></aside>
  </div>
  <div id="pulse"></div>
  <div id="keys" role="dialog" aria-label="Keyboard" hidden></div>
`;
}

export function getLiveHtml(meta: PageMeta = {}): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CCTrace</title>
  <link rel="icon" href="${FAVICON_HREF}">
  <script>${PREFS_SCRIPT}</script>
  <style>
${FRAME_CSS}
${pageCss}
  </style>
</head>
<body>
  ${shellHtml()}
  <!--CCTRACE_DATA--><!-- renderSnapshot injects window.__PAIRS__ HERE, after
       the shell markup: a 200 MB payload parsed in <head> is a blank tab
       until it finishes (item 5). -->
  <script>${markedSrc}</script>
  <script>
${pageData(meta)}
${PAGE_SCRIPT}
  </script>
</body>
</html>`;
}

/**
 * Self-contained static HTML with the pairs embedded — same UI as the live
 * view, but loads from window.__PAIRS__ and skips the WebSocket. For offline
 * review of a saved .jsonl trace.
 */
export function renderSnapshot(tracePairs: TracePair[], meta: PageMeta = {}): string {
  // Inject AFTER the shell markup and before the page script (item 5): the
  // payload is defined before anything reads it, and the browser has
  // already painted the rail and the loading skeleton by the time it starts
  // parsing a multi-hundred-megabyte array. In <head> it was a blank tab
  // until the whole thing landed.
  const html = getLiveHtml(meta);
  const inject = `<script>window.__PAIRS__ = ${jsonForScript(tracePairs)};</script>`;
  // Function replacement: a string replacement would $-substitute the payload
  // ($$ collapses, $& / $` splice document text into the JSON) — captured
  // conversations about code contain those daily.
  return html.replace("<!--CCTRACE_DATA-->", () => inject);
}

/**
 * Self-check for a rendered snapshot: re-extract the embedded __PAIRS__
 * payload and prove it still parses to the pairs we meant to embed. This is
 * the write-time grammar gate — if an escaping regression (or a payload we
 * never anticipated) breaks the embedding, the CLI warns instead of silently
 * shipping a snapshot that dies on load. Returns null when healthy, else a
 * one-line problem description.
 */
export function verifySnapshot(html: string, expectedPairs: number): string | null {
  const m = html.match(/<script>window\.__PAIRS__ = (.*?);<\/script><!-- renderSnapshot/s);
  if (!m) return "embedded __PAIRS__ script not found";
  if (m[1].includes("<")) return "embedded payload contains a raw '<' (tag breakout)";
  let parsed: unknown;
  try {
    parsed = JSON.parse(m[1]);
  } catch (e) {
    return `embedded payload is not valid JSON: ${(e as Error).message}`;
  }
  if (!Array.isArray(parsed)) return "embedded payload is not an array";
  if (parsed.length !== expectedPairs) {
    return `embedded ${parsed.length} pairs, expected ${expectedPairs}`;
  }
  return null;
}

/**
 * JSON.stringify for embedding inside an inline <script>. Plain stringify is
 * unsafe here: a captured payload containing the literal "</script>" (common
 * when Claude is discussing HTML) closes the tag early and the browser throws
 * "Invalid or unexpected token". Escaping "<" as \u003c makes any tag-like
 * substring inert; U+2028/U+2029 are valid in JSON but are newlines to a JS
 * parser, so escape those too. All three decode back to the original on parse.
 */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
