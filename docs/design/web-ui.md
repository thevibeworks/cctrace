# cctrace web UI

The behaviour spec for the page `src/ui.ts` assembles. The rules it follows
are in `ui.md`; the reasons behind them are in `TASTE.md`.

## How the page is put together

One self-contained page serves the live view, `cctrace view` and offline
snapshots. `getLiveHtml(meta)` is the served page; `renderSnapshot(pairs,
meta)` is the same page with the pairs embedded as `window.__PAIRS__`.

    src/ui.ts            data, inlined functions, the shell's markup
    src/chrome.ts        what both pages share: the bar, theme, promptLine
    src/web/frame.css    tokens, bar, buttons, menus   (both pages)
    src/web/page.css     the trace page
    src/web/page/*.js    the trace page's script, in this order: state, frame,
                         live, format, requests, route, detail, session, hover,
                         outline, convo, panes, context, replay, controls, pulse
    src/web/tip.js, strip.js               the tip, a scrolling strip (both pages)
    src/web/dashboard.css, dashboard.js    the runs page

The files are imported as text, so they embed in `bun build --compile`. The
page scripts are concatenated into ONE scope: a function is visible
everywhere, a `let` only to code that runs after its file. Pure extraction
(`summarize.ts`, `session.ts`, `context.ts`, `replay.ts`, `cost.ts`, ...) is
inlined through `Function.prototype.toString()`, which is why the binary is
never built with `--minify`.

The loading shell (`#boot`) is markup placed before the data script, so the
browser paints the bar and a skeleton while the trace is still arriving. The
server sends `{type:"loading", pairs, bytes}` ahead of `init` and the shell
says "Receiving 480 requests, 71.0MB". A lost socket or 15s takes it down.

## The bar

Left to right:

- The mark. On a served page it links to the runs page.
- **Identity**: client glyph, project, `/`, title, live state. The title is
  `PageMeta.sessionTitle`, else the first real prompt (`firstPromptOfPair`),
  else the trace file. The state is `live` / `tail` / `offline`, or `saved` /
  `snapshot` on a page with nothing to follow. Clicking opens the identity
  menu: project path, session id, trace path (each copies in full), client,
  start, what the page folded or the server keeps folded, then the other live
  runs, then "All runs".
- **Account**: whose quota the run spends (`src/account.ts`). The hover has the
  email and the plan. It is worked out, never asked for:
  - *Which one*: the organization named in the newest REPLY. The user id in the
    request is what the client believes, and that is stale after credentials
    are swapped (15 of 187 recorded runs named the wrong account that way). It
    only tells the members of one team apart.
  - *Who that is*: the provider's own answer to the client, email and plan, from
    Claude Code's bootstrap or Codex's usage poll. Kept in
    `<data-dir>/accounts.json`, so one run that saw it names all of them; the
    newest answer stands.
  - *Shown as* the part of the email before the @; the whole email when two would
    read the same; with the plan when one login has two organizations. With an
    API key or a relay there is no account on the wire, so it is the host. An
    exported page names nobody.
- **Tabs**: Session, Context, Requests, Runs. The identity has a fixed share
  of the width so the tabs do not move between views.
- **Totals**: cost, tokens in, tokens out, of the whole run; requests, the
  breakdown, time span and file size are the hover. A thread says which part
  of it is its own ("$1.20 of $1.74"). Figures that do not fit drop whole.
- **Find** and **Replay**, in Session.
- **The overflow menu**: theme, mask, focus, keyboard; on served pages the
  downloads (`/api/session.md` and `.jsonl` per session,
  `/api/snapshot.html`); version and update notice. Nothing in it changes the
  trace: purge, compact and merge are commands.

Mask blurs `data-mask` values (`title`, `sid`, `usage`) for screen sharing;
hover reveals one. `sid` is off by default. It is display only: capture-time
redaction is `src/redact.ts`.

## Addresses and the selection

| Hash | Lands on |
|---|---|
| (empty) | Session when the trace has a conversation, else Requests |
| `#/session[/<sid8 or key>[/<key>]]` | a session, or one thread of it |
| `.../~3` `.../~3.4` | ask 3; step 4 of ask 3, selected |
| `.../@<pair>` `.../@<a>..<b>` | replay paused at a moment; a slice |
| `#/context[/<key>[/<key>]][/=<deck>]` | the context window; `=stream`, `=events` |
| `#/requests` | the list |
| `#/p/<pair>` | the list with that request open |
| `#/trajectory/...` | an old link: the stream deck |

`GET /s[/<sid8>]` redirects to the session hash, for statuslines.

`stepId` is the selection, a pair id. Picking a step in any view sets it, and
every tab opens on it: Requests marks and scrolls to the row, Session scrolls
to the step, Context pins the column. A request outside every thread can be
open as evidence but is never the selection.

`threadAddr(thread)` in `session.js` is the address book: what each visible
turn's address is, which pair is where, and per ask its text, steps, calls,
errors, cost and time. A request whose reply matched no turn still counts
toward the ask it was sent under.

## Session

**The tape** (`#replay-bar`). At rest it is the strip ccx draws over a
session (`renderTape`, styled in `house.css`): an orange cell per ask, a cell
per step, as wide as it took (2 seconds to 5 minutes) and as tall as it
touched the world. A click goes to the step, the blue cursor is the reader.
"clock" opens the ruler and the full lanes (asks, model, tools, agents,
harness), which is remembered in `cctrace-tape`; replay always shows them. There
the axis is the selected thread's own time, idle gaps over two minutes folded
to a hatched break that says how long, and the wheel zooms. Engine and lane
rules: `replay-stage.md`.

**The outline** (`#threads`). One row grammar, `orow()`: address, words,
state. Asks, their steps, the final answer, subagents under the step that
spawned them (three, then a count), and what happened to the history where it
happened: compacted, rewound, superseded, failed requests (one row per run of
them), a model change. The state cell is empty unless it is `error`, `failed`,
`weak cache` or `cold cache`. The chevron on an ask folds its steps. Side
requests (title generation, probes, side queries) fold at the bottom. A trace
with one session and one conversation has no header row for either; several
sessions are sections, newest activity first, titled by their first ask, the
id shown on hover and copied on click. Hidden and shown with `[`, remembered.

**The facts line** (`#session-heading`): the outline toggle, the parent link
in a subagent, the thread picker, then model and effort, cost, requests,
tokens in and the cached share, tokens out, wall-clock, and only if there are
any: failed requests, cut-off streams, tool errors, superseded, unplaced. Each
hover is its breakdown.

**A session that is not here.** An address names one session. When this page
does not have it, it asks `GET /api/where?sid=`, goes there if exactly one other
run has it, lists them if several do, and otherwise says "Session deadbeef is
not in this run". It never shows another session instead. On a live page the
session may still arrive, and then it opens.

**The jumps** (`#jumps`, `panes.js`), a column right of the text: top, system
prompt, previous and next ask with the position, final answer, next error with
the count, latest. Words and keys when the pane is wide enough, glyphs when it
is not, a row above the live line on a phone. One that leads nowhere is dimmed.

**Pane widths.** The outline, evidence, the balance and the inspector have a
grip on their edge: drag it, or focus it and use the arrow keys (with Shift for
bigger steps); double-click resets. Remembered as `cctrace-pane-<id>`.

**The conversation** (`#convo`), one grid: address margin, 46 to 62rem of
words, beside the outline.

- `Setup`, one line: the system prompt, the tools and the instructions sent
  with the first ask. It opens to all of them.
- The ask, on the only ground. Harness text inside the same message is taken
  out of it. A slash command reads as the command.
- A step. Its text is on the page. Its calls are one line: a single call keeps
  the wire's tool name and its object; several plain calls become a sentence
  ("Read 2 files, ran 1 command") that opens to each call with its input and
  result. Subagents, skills, MCP calls and memory operations always keep their
  own line. At the right edge: errors, cost, time.
- The final answer, in full, and under it the receipt: steps, tool calls,
  errors, time, cost, model, and the stop reason when it is not `end_turn`.
- Harness notes: one faint line each. The families that repeat every step
  (token budget, terminal caveat, output style, date, a client's status lines)
  are hidden, counted on the facts line, and shown in place from there.
- `copy` stands at the end of an ask and of an answer, as a word.
- A result is read inside its call. A long one is bounded and scrolls, with
  its size and `expand`. Edits render as diffs, todos as a list, plans as
  markdown, images at reading size with a lightbox.

The margin address opens the request beside the text; the reading position
does not move. `Enter` does the same for the step being read.

Live, the page opens at the newest step and follows while the reader is at the
end; otherwise it holds still and says "3 new steps below" under the text. A
saved trace opens at the top. Re-renders patch only the nodes that changed
(`applyConvoParts`), so an open fold or a selection survives a pair landing.

The default thread is the main conversation of the newest session that got an
answer.

## How the conversation is rebuilt

`src/session.ts` groups model-call pairs into threads, one
`buildSession(pairs, wire)` entry for BOTH wire dialects (`wireDialect`
dispatches per pair). Anthropic: by the `x-claude-code-agent-id` header
when present (cc ≥ ~2.1.2xx stamps every sidechain request with it —
exact grouping), else by a signature of the first message's USER text
(`firstUserText` skips the injected `<system-reminder>` context block —
Claude Code prepends the same claudeMd/hook reminder to EVERY thread's
first message, so hashing raw content collapses main + all subagents into
one thread; that was a real bug). A message-thread continue (Claude Code
2.1.289+: `thread.previous_message_id`, only the new messages) takes the
thread of the request whose response it extends, found by response
message id; one whose predecessor is not on the page stays in its
session's conversation, unplaced, never a new thread. A full-history
request beside an open message thread is a side query (request-class
headers first: `x-claude-code-request-class: auxiliary`,
`x-claude-1p-request-class`; structure second) and becomes a utility
thread. OpenAI Responses (codex/grok,
`src/dialects/openai.ts`): by the wire conv header named in the client's
wire table (codex `thread-id`, grok `x-grok-conv-id` — grok's parallel
conversations split cleanly), sig fallback for header-less calls;
`input[]` items normalize into the same turn/block model (message->text,
function_call/custom_tool_call->tool_use, `*_output`->tool_result,
reasoning->thinking — grok summaries readable, codex encrypted -> a
placeholder), the final SSE `response.completed` event carries the whole
output + usage (OpenAI input_tokens includes cache, peeled off to match
the chips' convention; reasoning_tokens -> thinking), and codex
`request_kind:"prewarm"` probes / grok `recap-*` convs classify as
utility. OpenAI Chat Completions (kimi,
`api.kimi.com/coding/v1/chat/completions`, 2026-07-20) is a THIRD wire
sub-shape adapted INTO the Responses model rather than a third dialect:
`openaiInput(req)` maps `messages[]` -> the same input items (system/user
message, `reasoning_content`->reasoning, `tool_calls`->function_call, a
`tool` role msg->function_call_output) and a branch in `openaiCompleted`
assembles the streamed `chat.completion.chunk` deltas (content, reasoning,
index-buffered tool_calls) + `usage` {prompt_tokens/completion_tokens/
prompt_tokens_details.cached_tokens} into the same {output,usage} object —
so openaiBlocks / normalizeOpenaiTurns / extractOpenaiInfo / attribution /
compaction stay identical and `wireDialect` stays two-valued (callers read
the conversation via `openaiInput`, never `req.input`). Chat Completions
has no conversation HEADER (x-trace-id is per-request) — kimi threads
always take the first-user-text sig fallback — but K3 sends the SESSION id
in the request BODY: `prompt_cache_key: "session_<uuid>"`, stable across
subagent threads, auto-compaction, and `--resume` across processes
(devlog 2026-07-20-kimi-k3-wire-facts). The wire table names it
(`sessionBodyField`), extractSessionId reads it (bare uuid), compact
stubs preserve it — session identity, never a thread key (subagents
share it). Kimi auto-compaction repacks at msgs=4: the original first
user message with LATER user text merged in (NOT verbatim — the sig
fallback splits here) + the working summary re-sent as a USER message
("The conversation so far has been compacted..."). Reunification for
openai threads is marker-gated on that summary preamble (structural
signals alone could false-claim a tail subagent — same sid, same system
prompt); a marker-merged continuation appends without the 10-turn-drop
heuristic since the repack is known, not inferred. Subagent linking has no known OpenAI wire marker yet — those
threads list as separate chats. Subagent threads link to the Task/Agent tool_use that spawned them
by prompt (the dispatch prompt lands verbatim as the first user text,
read from the rebuilt window when the first request is a continue) and
are classified `agent` even unlinked via wire markers (agent-id header,
`cc_is_subagent=true` billing block, Agent-SDK system prompt) so they
never compete with the main chat. The Workflow tool takes a script, not
a prompt, and the wire names no parent: a `workflow-subagent` thread
links only when exactly one Workflow call is open across its first
request (from its tool_use until the harness's task-notification naming
it); otherwise it stays unlinked, labeled from `x-claude-code-agent-type`.
Never inferred from prompt text. Turns rebuild from each thread's longest
window (materialized for a continue) + its response; per-turn usage/duration attributes to the wire
request that produced it — index-first (index = the request's history
length), content-verified against the pair's assembled response
(turnContentSig, capped compare), content-scan on mismatch (Claude Code
repacks history with ephemeral notice turns, so indices drift).
/compact REPACKS history (shorter + rewritten: tool_use turns become
text, a recent tail survives verbatim) — two consequences handled in
buildSession (2026-07-20): requests FOLLOWING the spine merge in via a
context-verified anchor (deepest post-compact turn still in the spine,
2 aligned neighbors — boilerplate sigs collide) so post-compact turns
append at their timeline position instead of vanishing + flagging; and
a 10+ turn drop below the running max marks the repack (notice wobbles
are 1-3), gating supersession claims — a pre-compact pair judged
against a post-compact spine classifies unattributed, never
superseded. A FULL /compact goes further: message[0] becomes the
continuation summary, which mints a new sig — that thread REUNIFIES
into the same session's deepest-history conversation started before
it (the summary even quotes old Task dispatch prompts, which
false-claimed it as a subagent), and with no verbatim overlap the
whole post-compact packing appends at the timeline tail (the summary
turn is a real event). Reunification is STRUCTURAL, not string-gated
(round 11): same real sid + same system identity block (first
non-billing system block — subagents/utilities differ) + smaller
start + a parent quiet forever; the harness preamble text ("This
session is being continued...") is one extra vote, so a reworded or
customized harness degrades gracefully. A history drop is NOT always a
compaction (2026-07-22): a /rewind truncates and regrows on a new
branch. The discriminator is index geometry — a fold's surviving tail
aligns at SHIFTED indices (the history above it shrank into a
summary), a rewind's shared content is a same-index PREFIX; and with
no anchor at all, a same-sig thread that was never reunified can't be
a real compact (every observed compact shape rewrites msg[0] and
splits the sig — merged continuation requests are stamped `_cont`).
The degenerate msg[0]-to-msg[0] anchor with zero verified context is
rejected outright: msg[0]'s sig is the injected <system-reminder>
prefix, identical for every request, and it once claimed a rewind-to-start as a fold.

Pairs
matching nothing classify prefix-divergent (internal field t.rewound)
or UNATTRIBUTED (assistant turns without a
pair say so quietly, never silently blank). Prefix-divergent pairs
DISPLAY as "superseded", never "/rewind" — the detection fires equally
for /rewind, edited messages, and ephemeral injected exchanges (the
auto recap prompt is injected, answered, then dropped from history —
a real false-"rewound" bug, 2026-07-20).

Harness text sent with role "user" is not the human. `harnessTurnKind` names
it (recap, notification, reminder, tool-load, skill, context) and `loopTurns`
keeps it inside the open ask. Only a notification, and text the model answered
before any ask, heads a turn of its own. Text ahead of the first ask joins it.

## Requests

A table: step, request, model and effort, in, out, cached, cost, first token,
time, at. The request column says what the model did (its first words, or its
calls), or method and path for anything that is not a model call. Subagent
rows carry the agent's name and its own address behind a branch glyph; side
requests carry their kind and no address. Notes appear only for what is out of
the ordinary: a failed status, a stop reason other than `end_turn` or
`tool_use`, a stream that ended early.

The bar beside the time draws it on a 30s scale, its light part the wait for
the first token. Cached is the share of the prompt read from cache, amber when
weak, `miss` when caching was asked for and nothing hit, and `expired` on the
newest model call once its hold time has passed.

Rows are grouped under the ask they served, the ask linking into Session. Two
conversations that ran at once are not filed under each other. More than two
minutes without a request is a hatched line that says how long.

The band (`filtering.md`): the text filter (url, status, headers, bodies), the
categories this trace has, both kept in the address (`#/requests?q=&cat=`), then the counted background toggle, earlier runs, select, tail,
clear. Background is telemetry, bootstrap, oauth, MCP registry, count tokens
and external. It starts hidden, the count names failures among it, the choice
is `cctrace-background`, and a text filter searches it regardless.

Select marks rows, `purge` confirms and posts `/api/purge {ids}`: the server
drops the pairs and rewrites the backing files (`purgePairsById`: atomic,
archive-preserving, skips files changed mid-flight). Not on snapshots.

## Evidence

The panel for one request, the same in every view: its address, position,
previous and next (the filtered list in Requests, the thread's steps in
Session), the id to copy. Then what it was, status and url, links to the other
views, the facts (model, effort, tokens, cache, first token, speed, cost),
timing (four stretches on one bar, then one line for the chunks that opens to the
plots), headers, bodies (pretty or raw, SSE as events or text), and last the
conversation as sent, because it is the long part. Headers open by themselves
only when the request failed. A folded body says why and offers the request
that kept the history, or the original from the server.

## Context

One band scopes everything under it: thread, request N of M, `latest`, the
address and clock, the brushed range, by step or by turn, zoom, and hiding the
chart. Under it the chart (context, time and cost on one axis under one
brush), then the balance beside a deck: Window (the icicle and its contents),
Stream (every record in order), Events (what grew or reclaimed the window). A
pick in any deck opens the inspector beside it; nothing opens it by itself.
The full spec is `context-view.md`, the money is `cost.md`.

`stepId` is the pinned step; the brushed range is the view's own and scopes
Stream and Events, never the balance. `Esc` peels inspector, range, zoom, pin.

## Replay

A time cursor over the same data: pairs that had landed by the cursor exist,
the rest do not (`visibleAt`). The button, `Space` or an arrow enters it.
Arrows step the thread, with shift every request; `[` `]` go ask to ask;
`Home` `End` the ends. Shift+drag cuts a slice, exportable as a page holding
exactly those requests. Above the outline the stage says what the step under
the cursor did and the tally so far. At the live edge the cursor follows new
pairs, elsewhere it holds and offers "back to live". Rules:
`replay-stage.md`; the proposal's open phases: `session-replay.md`.

## Keyboard

`?` shows this card. `/` find or filter. `Esc` closes the innermost: menu,
card, drawer, evidence, then the view's own mode, then the selection. It never
changes the view.

Session: `j` `k` steps, `J` `K` asks, `g` `G` ends, `s` setup, `a` final
answer, `e` next error, `Enter` evidence, `[` outline, `{` `}` sessions, `f` focus. Replay: `Space`, arrows,
`[` `]`, `Home` `End`. Context: arrows, `1` `2` `3`. Requests: `j` `k`,
`Enter`. With a fold focused, `j` `k` walk the folds of its pane.

## Narrow

Under 1100px the outline is 250px and steps aside for evidence. Under 760px
the tabs become a bottom bar, the outline a drawer, evidence a full sheet, the
balance a sheet over the deck, and controls are 40px. The page never scrolls
sideways.

## The live line

At the bottom of Session on live pages, in slots that keep their place:

1. **State** and its elapsed time: `Working` (forwarded, nothing back yet),
   `Thinking`, `Writing`, `Calling Edit` (from the stream), `Running tools` (the
   last reply stopped on `tool_use`), `Idle`.
2. **Cache**: the prompt-cache window, draining against the newest call's TTL.
3. **Speed**: while a reply streams, an estimate (`≈721 tok/s`, `src/live-rate.ts`,
   how far off: `../performance.md`); after it, the figure from the billed
   tokens. Nothing for a reply whose thinking nobody measured.
4. **First token** of the call in flight, or of the last one.
5. **Model** and effort of the call in flight.
6. **Account**, and the share used of its limits.
7. The tool that is running, with its object.

It redraws every second, which is why it alone may count down. Only changed
slots are redrawn, so a hover on one survives.

## The live wire

**Live wire** (WebSocket `/ws`, served pages only — a snapshot has none):
`loading` first (`{ pairs, bytes }`, 0.51 item 5 — a tiny frame sent
BEFORE init so the loading shell can state the size of the wait,
"receiving 480 requests · 71 MB", instead of showing a blank), then
`init` on connect (`{ pairs, traceBytes, starts, progress }`, the whole state, re-sent
wholesale when a speculative preload is evicted), `pair` per capture
(`{ pair, traceBytes }`), `history` when a continuity merge or `--with`
load lands (`{ pairs }`), `purged` after a select-to-purge (`{ ids }`),
and `start` — a model call that has been FORWARDED and has no response
yet, the "the model is thinking now" state:
`{ type: "start", start: { id, url, method, ts, client } }` (`TraceStart`
in src/types.ts — `id` is the id the eventual pair carries, `ts` is epoch
SECONDS like `request.timestamp`, `client` is stamped by the CLI's log
sink exactly like `pair.client`). Only MESSAGES-category calls start: a
count_tokens probe, oauth or telemetry is not a state (both proxies gate
on `categorizeUrl`). The server holds the open ones (`ingestStart` beside
`ingest` from createServer), replays them in `init.starts` — always
present, `[]` when nothing is in flight — so a page connecting
mid-request still knows, and drops one when the pair with its id lands or
after 10 minutes. `progress` says how far the open calls are,
`{ calls: { <start id>: { tokens, ttftMs, spanMs, quietMs, phase, tool?, blind? } } }`,
every 500ms while something streams and a page is connected; the bytes are read
only then. `pricing` (`{ pricing, pricingAges }`) replaces the page's prices
when a newer list came in. A start is never written to the trace: it is live
state, not wire data, so snapshots and `cctrace view` pages say nothing
about "now" (docs/design/replay-stage.md).

## The runs page

`/dashboard`, served identically by every live and view server from the shared
registry. The bar names the run THIS server holds and its tabs open it; Runs
and Storage are the page's own.

One list, one grid for the header and every row: client glyph, shape, title,
workspace, account, ran, requests, tokens, cost, size, last, actions. The title is the session
title, else the first prompt, else the trace file in faint ink. A viewer is
named by the run that produced its trace, joined on the path. A live row has
its totals so far, and says where it is ("live :8722"). A run recorded by a
cctrace before 0.58 has no totals while it is live. A run
whose trace no carrier holds says `trace gone` and is not a link.

By time, newest first, a heading per day with its runs and cost; live runs are
the newest there is. By workspace or by client is a choice, remembered; the
workspace column leaves when the group already says it. Each group pages by 20.

The band narrows it (`filtering.md`): text (title, prompt, project, client,
account, session id), `live`, and a strip of the workspaces with their counts.
The accounts stand in the bar, each with a meter per limit, ink when it is
nearly spent; a press shows only its runs. The whole state is in the address.

Account of a run: `account` in its registry entry, the key off its newest model
call, and `spend` with each one's share when the run changed accounts ("alpha +1"
in the row, both in the hover; the totals in the bar count each share where it
was spent). Runs before 0.58 get theirs from the background process that also
fills in shapes, by their first call; a live run of an older cctrace is read off
its trace, once.

A refresh that can't reach its server keeps the last picture and says so.

Each live row carries a **stop** button. It arms on the first click
("end session?" for a capture, "close?" for a viewer) and sends on the
second; arming decays after 5s. The page always posts to ITS OWN
origin, `POST /api/instances/stop {id[,force]}`, and that server
relays to the target's own port (`POST /api/shutdown`, node:http,
exactly how liveness is probed): a pid is neither addressable nor
trustworthy across the pid namespaces that share a data dir, while
port + run id name one run. The receiver compares the id against its
own before acting, so a stale row pointing at a recycled port cannot
kill the newcomer. A capture run stops the way Ctrl-C stops it, the
traced child takes SIGTERM and its exit runs the whole close-out
(flush, receipt, seal, tombstone), so stopping from the page never
costs a trace; `force` escalates to SIGKILL for a child that ignores
the polite ask. Rows for instances the port sweep found without an id
(pre-0.10 servers) get no button: unaddressable is not stoppable.
Stopping the instance that served the page is allowed and says so -
the note turns amber instead of freezing on a stale picture.

**Storage** reads as one question getting narrower: the whole store and one
stacked bar of where the bytes are (archived, held by a live run, legacy gz,
plain, one ramp off the brand ink); the archive plan with the page's one
primary action; then a bar per project, biggest first, each opening to its
files, with the tail folded into "N smaller projects".

**archive now** (`POST /api/store/archive`) spawns `cctrace compress
--all --yes` as a CHILD process and streams its output into the job
record the page polls every 2s; `{"cancel":true}` kills it between
files, and `{"dir":"<project dir>"}` archives ONE project
(`compress --dir DIR --yes`, same runner, still one job at a time -
the per-project `archive` button). That dir comes from a browser and
the job unlinks what it archives, so `storeDirArg` refuses anything
that is not a real directory strictly inside this server's store
root. The child is the point twice over: there is exactly one
implementation of archiving (the CLI), and a multi-GB archive never
runs on the event loop of a capture run, whose MITM proxy the traced
session depends on, the same reason the exit seal is a detached
helper (docs/design/store.md). What the job reports as reclaimed
comes from re-measuring the store before and after, never from
parsing the log.
