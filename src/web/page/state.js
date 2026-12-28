const pairs = [];
// Snapshot pages embed their pairs in <head>; live pages stream over WS.
const IS_SNAPSHOT = Array.isArray(window.__PAIRS__);
// Run identity injected by the server / snapshot writer ({} when unknown,
// e.g. a snapshot rebuilt by `cctrace view`). Declared before anything
// derives from it — IS_VIEW below reads it at top level.
// A served saved trace (cctrace view): the WebSocket is only the data
// channel — the page must read as a finished document, never as a live
// capture that happens to be "offline" (ui.md: never pretend).
const IS_VIEW = !IS_SNAPSHOT && META.mode === 'view';
// A --tail view: a saved trace being FOLLOWED — live behavior (auto-
// tail, pulse), but the chip says what it is.
const IS_TAIL = !IS_SNAPSHOT && META.mode === 'tail';
const IS_READING = IS_SNAPSHOT || IS_VIEW;
// Every pair enters through here: a structurally broken one (no request
// object / url — a torn trace line or a capture bug) is dropped with a
// console note. Renderers, buildSession, and the replay timeline all
// assume request.url exists; one bad pair must not blank the page.
let droppedPairs = 0;
let lastModelPair = null; // newest completed model call — the pulse's subject
let sessionRevision = 0;
let detailOriginal = null; // one explicitly loaded body, released on navigation
let replayOriginal = null; // one historical anchor loaded for replay
let replayLoad = null;
let traceBytes = META.traceBytes || 0; // .jsonl size on disk (ws frames refresh it live)
function ingestPair(p) {
  if (!p || !p.request || typeof p.request.url !== 'string') {
    droppedPairs++;
    console.warn('[cctrace] dropped broken pair', droppedPairs, p);
    return false;
  }
  p._cat = categorize(p.request.url, p.client, CLIENT_WIRE);
  if (p._cat === 'messages' || p._cat === 'tokens') sessionRevision++;
  pairs.push(p);
  if (p._cat === 'messages' && (!lastModelPair || pairEndMs(p) >= pairEndMs(lastModelPair))) lastModelPair = p;
  return true;
}

// Loading state reports only the data operation in progress.
let autoScroll = true;
let filter = '';
let activeCat = 'all';
let showPrior = true;      // include prior-run pairs in the Requests list
let selMode = false;       // select-to-purge mode (Requests view)
const selIds = new Set();  // selected pair ids
// Background traffic (telemetry, bootstrap, account polls, tunnels) is hidden
// behind a counted control: the list opens on the model calls, and says how
// much it is not showing. The choice persists.
const BACKGROUND = { telemetry: 1, bootstrap: 1, oauth: 1, mcp: 1, tokens: 1, external: 1 };
let showBackground = localStorage.getItem('cctrace-background') === '1';
// '' is undecided: route() lands on the session when there is one to read.
let view = /^#\/(context|trajectory)(?:\/|$)/.test(location.hash) ? 'context'
  : /^#\/(requests|p)(?:\/|$)/.test(location.hash) ? 'requests' : 'session';
let requestsDirty = true;
let detailId = null;        // request open in the evidence panel, in any view
let sessionSelKey = null;   // selected thread in the session + context views
let ctxGran = localStorage.getItem('cctrace-ctx-gran') === 'turn' ? 'turn' : 'step';
// THE selection: one wire request, shared by every view. Picking a step in
// the conversation, a column in the context chart or a row in the list sets
// it; the other views open on it. null = nothing picked (context follows the
// newest response).
let stepId = null;
let ctxEvFilter = 'all';    // context events filter
let ctxSort = localStorage.getItem('cctrace-ctx-sort') === 'order' ? 'order' : 'size';
// The three readings of one selection. The deck is a preference, so it
// survives reloads and thread switches; the RANGE and the ZOOM belong
// to the thread you are looking at and reset when it changes.
const CTX_MODES = ['window', 'stream', 'events'];
let ctxMode = localStorage.getItem('cctrace-ctx-mode') || 'window';
if (CTX_MODES.indexOf(ctxMode) === -1) ctxMode = 'window';
function setCtxMode(m) {
  if (CTX_MODES.indexOf(m) === -1) return;
  ctxMode = m;
  localStorage.setItem('cctrace-ctx-mode', m);
}
// The brush: an inclusive [i0, i1] over the thread's flat step list
// (never over the turn columns), so the granularity toggle re-draws
// the same selection instead of silently meaning something else.
let ctxRange = null;
let ctxZoom = 1;            // 1 = fit; >1 = the overview is N screens wide
let ctxFocusKey = '';       // context graph zoom (a node key; falls back to root)
let ctxSelKey = '';         // context graph selection (the window deck's pick)
// The inspector: one right panel for every deck. A pick opens it, x or Esc
// closes it. The facet is a preference: it holds across picks and
// falls back to content when the picked thing lacks it.
let ctxInspOpen = false;
let ctxFacet = 'content';
let ctxEvSel = null;        // the events deck's pick: { key, pairId } of a rolled run
let ctxAddr = null;         // the current thread's pairId -> {ord, step} map
let ctxLastFl = null;       // the icicle layout drawn last (the pick resolves against it)
let ctxEvRolled = [];       // the events deck's rolled rows as drawn last
let ctxInspLastKey = '';    // what the inspector showed last (a changed pick drops its scroll)
let ctxSummaryCollapsed = localStorage.getItem('cctrace-ctx-summary') === 'closed';
let ctxOverviewCollapsed = localStorage.getItem('cctrace-ctx-overview') === 'closed';
const liveSids = new Set(); // session ids seen so far (live-follow guard)
// Requests FORWARDED with no response yet, keyed by the id the eventual
// pair carries (the server's start events). Live state only: a
// snapshot has none, and the id is dropped the moment its pair lands.
const openStarts = new Map();
// What the server reads off the replies still arriving, twice a second:
// start id -> { tokens, ttftMs, spanMs, quietMs, phase, tool, blind }.
let liveCalls = {};
let sessionCache = { key: '', threads: [] };

// pairId -> pair. The session/context layers resolve pair ids inside
// per-turn loops; pairs.find() there is O(turns x pairs), which on a
// long trace is the difference between a rail that renders and one that
// stalls. Rebuilt only when the capture grows (pairs is append-only).
// Response message ids resolve too: a message-thread continue names the
// response it extends, and the context layer walks that chain (pairIndex
// is the same map for non-page readers).
let pairIdx = { n: -1, map: null };
function pairOf(id) {
  if (!id) return null;
  if (pairIdx.n !== pairs.length) {
    const m = {};
    for (const p of pairs) {
      m[p.id] = p;
      const rid = responseMessageId(p);
      if (rid) m[rid] = p;
    }
    pairIdx = { n: pairs.length, map: m };
  }
  return pairIdx.map[id] || null;
}

// modelPricing consults the ambient models.dev catalog (fail-soft: the
// embedded Claude table still prices Claude traffic without it).
if (META.pricing) window.__PRICING__ = META.pricing;

// Category metadata + categorizer are injected from src/categorize.ts, the
// single source of truth shared with the unit tests (no drift). The
// per-client wire tables come from src/clients — data, not code, so the
// plugin boundary stays in the source tree while the page stays flat.
const CAT_BY_ID = Object.fromEntries(CATS.map(c => [c.id, c]));
