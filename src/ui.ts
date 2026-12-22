import type { TracePair } from "./types";
import { CATEGORIES, categorizeUrl } from "./categorize";
import { clientLabel, wireTables } from "./clients";
import { CLIENT_ICONS, CCTRACE_MARK } from "./icons";
import { UI_ICONS } from "./vendor/ui-icons";
import { CHROME_CSS, NAV_SCRIPT, PREFS_SCRIPT } from "./chrome";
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

// The whole web UI lives in this file: one self-contained HTML page serving
// three views — the Requests list (with a split detail panel) and the Session
// view (wire timeline + reconstructed conversation side by side). The same
// page powers the live server (WebSocket) and offline snapshots (__PAIRS__).

// The cctrace mark: "cc" monogram + a dot->ring trace line. Kept as raw
// geometry (no font) so it renders identically inline and as a favicon.
// The mark lives in src/icons.ts (one source for every surface). Here it
// is the header lockup and the favicon; the favicon must be self-contained
// (a data: URL cannot read the page's custom properties), so it carries the
// same clay with the ink flipped by its own media query.
const HEADER_LOGO = CCTRACE_MARK;
const FAVICON_HREF = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><style>@media(prefers-color-scheme:dark){.ink{stroke:#f0efec}}</style><g fill="none" stroke-linecap="round"><path stroke="#d97757" stroke-width="30" d="M270.75 175.6A125 125 0 1 0 270.75 336.4"/><path stroke="#d97757" stroke-width="30" d="M395.75 175.6A125 125 0 1 0 395.75 336.4"/><line class="ink" stroke="#0b0b0b" stroke-width="12" x1="258" y1="256" x2="448" y2="256"/><circle fill="#d97757" stroke="none" cx="448" cy="256" r="20"/></g></svg>`,
);
const GITHUB_ICON = `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`;

const DASH_ICON = UI_ICONS.layoutGrid;
const DEST_ICONS = { requests: UI_ICONS.listFilter, session: UI_ICONS.messagesSquare, context: UI_ICONS.chartNoAxesColumn };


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
  diffHunk, richToolBody, clientLabel,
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
    ${CHROME_CSS}
${pageCss}
  </style>
</head>
<body>
  <!-- The frame (0.48): a destination RAIL on the left carrying the run's
       identity, and a header over the work surface that says what THIS
       destination is. The card that answers "what am I looking at" belongs
       to the navigation, not to a strip above the content; the header then
       spends its width on the destination's own numbers and controls. -->
  <div id="shell">
  <nav id="nav" aria-label="destinations">
    <a class="brand" href="#" title="cctrace &#8212; requests">${HEADER_LOGO}<b>cctrace</b></a>
    <div class="runcard">
      <span class="ctx" id="ctx"></span>
      <span class="status disconnected" id="status">offline</span>
    </div>
    <div class="dests">
      <button class="dest active" id="tab-requests" aria-label="Requests"><span class="gl">${DEST_ICONS.requests}</span><span class="lb">Requests</span><span class="n" id="dest-n-req"></span></button>
      <button class="dest" id="tab-session" aria-label="Sessions"><span class="gl">${DEST_ICONS.session}</span><span class="lb">Sessions</span><span class="n" id="dest-n-sess"></span></button>
      <button class="dest" id="tab-context" aria-label="Context" title="context&#10;The agent&#8217;s context window over time. An interactive overview on top &#8212; one column per wire request, a second track for where its time went &#8212; then three readings of what you select: the WINDOW (what the model is carrying, decomposed), the STREAM (every record the run produced, injections inline), and the EVENTS (what grew or reclaimed it).&#10;---&#10;&gt; drag the overview to select a range, wheel to zoom, click a column to pin it"><span class="gl">${DEST_ICONS.context}</span><span class="lb">Context</span><span class="n" id="dest-n-ctx"></span></button>
      <a class="dest" id="dash-link" aria-label="Runs" href="/dashboard" hidden title="dashboard&#10;Every live instance and recent run, all projects sharing this data dir.&#10;Any instance serves the same page."><span class="gl">${DASH_ICON}</span><span class="lb">Runs</span></a>
    </div>
    <div class="navfoot">
      <span class="inst" id="inst"></span>
      <span class="nav-icons">
        <span class="ver" id="ver"></span>
        <button class="icon-btn" id="mask-toggle" title="mask identity"></button>
        <button class="icon-btn" id="theme-toggle" title="theme"></button>
        <a class="icon-btn" href="https://github.com/thevibeworks/cctrace" target="_blank" rel="noopener" aria-label="GitHub" title="GitHub">${GITHUB_ICON}</a>
      </span>
    </div>
  </nav>
  <div id="work">
  <header>
    <button class="icon-btn" id="nav-toggle" aria-label="Collapse navigation" aria-controls="nav" aria-expanded="true" title="Collapse navigation">${UI_ICONS.panelLeftClose}</button>
    <h1 id="page-title">Requests</h1>
    <span class="count" id="stats"></span>
    <span class="trunc" id="trunc"></span>
    <span id="act-wrap"><button class="icon-btn" id="actions-toggle" aria-label="Trace actions" aria-expanded="false" aria-controls="act-menu" title="Trace actions">${UI_ICONS.ellipsis}</button><div class="act-menu" id="act-menu" aria-label="Trace actions"></div></span>
  </header>
  <!-- Toolbar grammar: scope narrows left to right — the list group
       (query + list-scoped toggles), then page behavior, then the trace
       controls holding the right edge in both views. Groups are spans so
       the session view hides whole groups, not button ids. Destinations
       are not here: they live on the rail. -->
  <div class="toolbar" id="toolbar">
    <span class="tb-group" id="tb-list">
      <input type="text" id="filter" aria-label="Filter requests" placeholder="Filter requests" title="Filter by URL, method, or status (/)">
      <button id="prior-toggle" class="active" title="previous runs&#10;Requests merged from earlier runs of this session — same wire session id, older trace files.&#10;---&#10;> click shows/hides them in the list">prev runs</button>
      <button id="select-toggle" title="select to purge&#10;Pick requests to delete from the trace file — a privacy tool, removal is permanent.&#10;---&#10;> rows grow a check gutter · Esc leaves selection">select</button>
      <span id="sel-actions">
        <span id="sel-count"></span>
        <button id="sel-shown" title="select all shown&#10;Selects every request currently listed.&#10;---&#10;> filter first — pick a category chip, then select all shown">all shown</button>
        <button id="sel-none" title="clear the selection">none</button>
        <button id="sel-purge" title="purge selected&#10;Removes the selected requests from the page AND rewrites the backing .jsonl trace file(s).&#10;---&#10;> no undo — a confirm dialog spells out what gets deleted">purge</button>
      </span>
    </span>
    <span class="tb-group" id="tb-find">
      <input type="text" id="sfind" aria-label="Find in session" placeholder="Find in session" title="Find in session (/)&#10;Enter: next hit; Shift+Enter: previous; Esc: clear">
      <span id="sfind-count"></span>
    </span>
    <span class="tb-group" id="tb-page">
      <button id="autoscroll" class="active" title="tail&#10;Stick to the newest request as pairs arrive.&#10;---&#10;> click toggles">tail</button>
      <button id="clear" title="clear the page&#10;Empties the request list on this page only — the trace file is untouched.">clear</button>
    </span>
    <span class="tb-group" id="tb-trace">
      <button id="replay-toggle" title="replay&#10;Step back through the session as it happened: the trajectory strip — lanes over wall-clock — above, the loop row — where in the agent's loop the cursor sits — under it, the beat at the top of the outline.&#10;---&#10;> ←/→ step turns · shift+←/→ step requests · [ / ] jump chapters&#10;> Space plays · drag scrubs · shift+drag selects a slice&#10;> wheel zooms the strip · click a span jumps there&#10;> F presentation · Esc peels present, then replay">${UI_ICONS.play}<span>replay</span></button>
      <button class="icon-btn" id="focus-toggle" aria-label="Focus session" aria-pressed="false" title="Focus session">${UI_ICONS.maximize}</button>
    </span>
  </div>
  <div class="cats" id="cats"></div>
  <!-- The loading shell (item 5): markup, not a render — it sits BEFORE the
       data script, so the browser paints the rail, the header and a
       skeleton of rows while a hundred megabytes of trace are still
       parsing or streaming. Boot removes it once the pairs are in. -->
  <div id="boot" role="status" aria-live="polite">
    <div class="boot-line" id="boot-n">loading trace</div>
    <div class="boot-rows">${'<span class="boot-row"></span>'.repeat(22)}</div>
  </div>
  <div id="notice" hidden></div>
  <div id="split">
    <main id="pairs"><div class="boot-wait" role="status">Loading trace...</div></main>
    <aside id="detail"></aside>
    <div class="nav-rail" id="rail-detail"></div>
  </div>
  <div id="session-view">
    <div id="replay-bar">
      <div id="rp-lanes" data-depth="map" title="trajectory&#10;Lanes over wall-clock: the human's prompts, the model's requests, the tool gaps, the subagents, and the harness marks (✂ compaction, ✗ failed). The selected thread draws full, the others ghost; the faint marker tracks where the conversation is scrolled. While replaying, everything right of the playhead is dimmed — it has not happened yet.&#10;---&#10;> click jumps the conversation there · ⏵ replays · wheel zooms&#10;> replaying: drag scrubs · shift+drag selects a slice&#10;> the ▾ chevron folds the lanes to the clock row">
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
        <button class="rp-btn" id="rp-restart" title="jump to start&#10;> key: Home" aria-label="Jump to start">${UI_ICONS.skipBack}</button>
        <button class="rp-btn" id="rp-play" title="play / pause&#10;Idle gaps compress to ≤2s.&#10;> key: Space · speeds 1/2/8/60x" aria-label="Play or pause">${UI_ICONS.play}</button>
        <button class="rp-btn" id="rp-end" title="jump to the end of the tape&#10;On a live run that is the live edge — replay tails from there.&#10;> key: End" aria-label="Jump to end">${UI_ICONS.skipForward}</button>
        <span class="rp-speeds">
          <button class="rp-speed active" data-speed="1">1x</button>
          <button class="rp-speed" data-speed="2">2x</button>
          <button class="rp-speed" data-speed="8">8x</button>
          <button class="rp-speed" data-speed="60">60x</button>
        </span>
        <span id="rp-time">0:00 / 0:00</span>
        <span id="rp-slice-chip"></span>
        <span id="rp-live"></span>
        <button class="rp-btn" id="rp-exit"></button>
      </div>
    </div>
    <div id="session-heading">
      <button class="icon-btn" id="threads-toggle" aria-label="Collapse session navigation" aria-controls="threads" aria-expanded="true" title="Collapse session navigation">${UI_ICONS.listTree}</button>
      <a id="thread-parent" hidden></a>
      <select id="thread-jump" aria-label="Jump to thread"></select>
      <div class="chips" id="session-chips" role="group" aria-label="Session statistics" tabindex="0"></div>
    </div>
    <div id="session-main">
      <button id="threads-dismiss" aria-label="Close session navigation" tabindex="-1"></button>
      <aside id="threads" aria-label="Session navigation"></aside>
      <main id="convo"></main>
      <div class="nav-rail" id="rail-session"></div>
    </div>
    <button id="tail-pill" title="Jump to the newest turn">↓ new activity</button>
    <div id="pulse"></div>
  </div>
  <div id="context-view"></div>
  </div><!-- /#work -->
  </div><!-- /#shell -->

  <!--CCTRACE_DATA--><!-- renderSnapshot injects window.__PAIRS__ HERE, after
       the shell markup: a 200 MB payload parsed in <head> is a blank tab
       until it finishes (item 5). -->
  <script>${markedSrc}</script>
  <script>
${pageData(meta)}
${NAV_SCRIPT};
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
