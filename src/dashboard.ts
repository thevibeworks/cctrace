import { shapeSvg } from "./shape";
import { CLIENT_ICONS } from "./icons";
import { UI_ICONS } from "./vendor/ui-icons";
import { FRAME_CSS, PREFS_SCRIPT, barHtml, promptLine } from "./chrome";
import { clientLabel, wireTables } from "./clients";
import { escHtml } from "./session";
import dashboardCss from "./web/dashboard.css" with { type: "text" };
import tipJs from "./web/tip.js" with { type: "text" };
import stripJs from "./web/strip.js" with { type: "text" };
import dashboardJs from "./web/dashboard.js" with { type: "text" };

// The runs page: every live run (heartbeat/probe-verified) and the finished
// ones (registry tombstones), across all projects and containers sharing
// this data dir. Served at /dashboard by EVERY live/view server: the
// registry is shared, so any port answers with the same picture and there
// is no "main" instance to find first. Data comes from the existing
// endpoints (/api/instances, /api/runs, /api/self, /api/store): the page is
// a reader, never a fourth liveness judge.
//
// It wears the trace page's bar, unchanged: the identity and the Session /
// Context / Requests tabs are the run this server holds.
//
// Rows open directly: live rows go to that run's own UI, past rows to
// /view/<run-id>, a snapshot this server renders on demand from the run's
// trace (server.ts resolves the id through the registry; the page never
// names a file). Row stats are stamped into the tombstone at exit; the
// on-disk size is re-stat'd by /api/runs per request.
export function getDashboardHtml(meta: { version?: string } = {}): string {
  const version = escHtml(meta.version || "");
  const bar = barHtml({
    who: `<span class="runid" id="ctx"><span class="runid-title">All runs</span></span><span class="status snapshot" id="status"></span>`,
    menu: `<div id="who-facts"></div><hr><a class="mi" href="/trace"><span class="mi-l">Open this run</span></a>`,
    tabs: `<a class="tab" href="/trace#/session">Session</a>
      <a class="tab" href="/trace#/context">Context</a>
      <a class="tab" href="/trace#/requests">Requests</a>
      <a class="tab active" id="tab-runs" href="#runs" aria-current="page">Runs</a>
      <a class="tab" id="tab-store" href="#store">Storage</a>`,
    tools: `<div class="accts" id="accts" role="group" aria-label="Accounts"></div>
    <button class="icon-btn" id="refresh" aria-label="Refresh" title="Refresh">${UI_ICONS.refreshCw}</button>
    <div class="menu-right">
      <button class="icon-btn" id="actions-toggle" aria-label="More" aria-haspopup="true" aria-expanded="false" aria-controls="act-menu">${UI_ICONS.ellipsis}</button>
      <div class="menu" id="act-menu">
        <button class="mi" id="theme-toggle"></button>
        <hr>
        <div class="menu-foot"><span>${version ? "v" + version : ""}</span><a href="https://github.com/thevibeworks/cctrace" target="_blank" rel="noopener">GitHub</a></div>
      </div>
    </div>`,
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Runs \u00b7 cctrace</title>
<script>${PREFS_SCRIPT}</script>
<style>
${FRAME_CSS}
${dashboardCss}</style>
</head>
<body>
${bar}
<h1 class="sr" id="page-title">Runs</h1>
<div class="band" id="runs-toolbar">
  <input class="field" id="run-filter" type="text" aria-label="Filter runs" placeholder="Filter runs" title="Title, prompt, project, client, session, account  /">
  <button class="chip" id="live-only" aria-pressed="false"><i class="live-dot"></i>live <span class="n" id="live-n"></span></button>
  <i class="band-rule"></i>
  <div class="strip" id="places" role="group" aria-label="Workspace"></div>
  <span class="band-gap"></span>
  <button class="btn" id="clear-filters" hidden>clear</button>
  <span class="seg" id="grp" role="group" aria-label="Order">
    <button data-g="day">by time</button>
    <button data-g="project">by workspace</button>
    <button data-g="client">by client</button>
  </span>
</div>
<div id="note" role="status" hidden></div>
<main id="content">
<section id="runs-section" aria-label="Runs"><div class="list" id="runs"></div></section>
<section id="store-section" aria-label="Storage" hidden>
<div class="sect"><h2>The store</h2><span class="stat" id="store-root"></span></div>
<div id="store-overview"></div>
<div class="sect"><h2>Archive</h2></div>
<div id="store-plan"></div>
<div class="sect"><h2>Projects by size</h2><span class="stat" id="store-projn"></span></div>
<div id="store-projects"></div>
</section>
</main>
<script>
var UI = ${JSON.stringify(UI_ICONS)};
var ICONS = ${JSON.stringify(CLIENT_ICONS)};
// The plugins' own wire tables (src/clients), for how each client writes
// its name.
var CLIENT_WIRE = ${JSON.stringify(wireTables())};
${clientLabel.toString()}
${promptLine.toString()}
${shapeSvg.toString()}
${tipJs}
${stripJs}
${dashboardJs}</script>
</body>
</html>`;
}
