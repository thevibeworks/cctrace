# The web UI

One self-contained page serves the live view, `cctrace view` and offline
snapshots: the same UI, three ways in.

## The bar

The top line says what you are looking at (`project / title`, the client's
mark, live or saved), where you are (Session, Context, Requests, Runs) and what
the run came to (cost, tokens, requests). Click the title for the project path,
the session id and the trace path, each copied with a click, and for the other
runs that are live right now. The label after it is the account whose quota the
run spends. The `...` menu holds the theme, a mask for
screen sharing, downloads (transcript, requests, an offline page, the wire
spec) and the actions that rewrite the trace.

Pick a step in any tab and the other tabs open on it. A step has an address,
`3.4` for the fourth step of your third ask. It reads the same everywhere and
it is a link: `#/session/<id>/~3.4`.

## Session

The page opens here when the trace holds a conversation. Your asks are the
blocks with a ground. Under each, the agent's words, and its work as one line
per step: "Read 4 files, ran 2 commands", then errors, cost and time. Click a
line to see the calls and their results. The final answer is always in full,
with a line under it for what the ask came to.

- The column to the right of the text jumps: top, system prompt, previous and
  next ask, final answer, next error, latest. The letters are their keys.
- Drag the edge of any side panel to resize it. Double-click puts it back.
- Click the number in the margin, or press `Enter`, and the request behind
  that step opens beside the text.
- `Setup` at the top opens to the system prompt, the tools and your project
  instructions as they were sent.
- The outline on the left lists every ask and step, subagents under the step
  that started them, and compactions, rewinds, failed requests and model
  changes where they happened. `[` hides it.
- Reminders the CLI adds to every step are hidden behind a count above the
  conversation.
- The strip at the top is the run against time: your asks, and under them the
  model, the tools and the waiting. Click it to go there. The chevron opens
  every lane.
- On a live run the page follows while you are at the end. Scroll up and it
  stays put and tells you how many steps are new.

**Replay** plays the run as it happened. `Space` plays, arrows step, `[` and
`]` go from ask to ask, and the page shows only what had landed by then.
Shift+drag on the strip cuts a slice you can export as its own small page.

## Requests

Every request in a table: which step it was, what the model did, model and
effort, tokens in and out, how much came from cache, cost, first token,
duration. Rows sit under the ask they served. A hatched line marks a stretch
of more than two minutes with nothing on the wire.

Telemetry, startup, sign-in, registry and token-count requests start hidden;
the line above the table says how many and shows them. The filter searches
urls, headers and bodies, hidden ones included, and stays in the link. Click a row for its timing,
headers, bodies and conversation. **Timing** says where the call's time went, and
how much of it was cctrace ([performance](performance.md)).

`select` picks requests to purge from the trace file. There is no undo.

## Context

What the model was carrying at each request, and what it cost. One column per
request, colored by what the window is made of: system prompt, tool schemas,
your messages, injected context, replies, tool results. Under it, where that
step's time and money went. Scissors mark compactions; a `$` marks a step that
paid for its prefix again.

Click a column to pin it, drag across several to select a range, wheel to
zoom. The left side balances the pinned step: billed tokens, share of the
model's window, the six parts, the heaviest tools, time, money and quota. The
right side reads the selection three ways:

- **Window**: the request as a graph where width is tokens. Click into it.
- **Stream**: every record in order, with injected context where it entered.
- **Events**: what grew or reclaimed the window, each linked to its request.

Click anything to open it in the inspector: its content, a tool's schema,
which step first carried it and how often it was sent again since.

Every step is exact. The captured request is the assembled context, or for a
message-thread continue (Claude Code 2.1.289+) the chain of requests it
extends. Estimates wear `≈` and never replace what the provider reported.

## Runs

`/dashboard`, on any live port, lists every live and finished run on this data
dir by what it was about, newest first. Click one to open it. The strip above
the list has your workspaces: click one to see only its runs, Ctrl- or
Cmd-click to add another, click it again for all. `[` and `]` step through them.
The names in the bar are your accounts, with what is used of their 5-hour and
7-day limits; click one for its runs, hover for the email and the plan. There is
nothing to set up: every reply says which account it was charged to. What you
filtered by is in the link. `stop` ends a live run (it asks twice) and still
seals its trace. **Storage** shows what the traces weigh and archives them.

## Keyboard

`?` shows every key. `/` finds, `Esc` closes the innermost thing. In Session:
`j` `k` steps, `J` `K` asks, `g` `G` top and bottom, `s` system prompt, `a` final
answer, `e` next error, `f` focus.

## Also

- **Estimated cost** -- every messages request shows an estimated USD cost
  (Anthropic's own price list as Claude Code receives it, then models.dev, then
  a table built in; web searches included; cache
  read/write TTLs priced separately; Fable 5.1 / Mythos 5.1 read the
  cache at 0.025x, Fable 5.2 / Mythos 5.2 are $8/$40 with 0.025x reads,
  Opus 5.5 is $4/$20 with 0.05x reads, Sonnet 5 is $2/$10 and Sonnet 5.5
  reads at 0.05x, Haiku 5.5 is $0.10/$0.50, long context on Claude 4.6+ is
  standard-rate except Haiku 5.5 over 100K prompt tokens), with per-ask
  and per-thread totals in Session. Three modifiers are named in
  the cost tooltip: fast mode when the response's `usage.speed` is "fast"
  (Opus 5.5 / 5 / 4.8, every rate doubled), US-only inference
  (`inference_geo: "us"`, 1.1x) and Haiku 5.5's long-prompt tier
  ($0.50/$2.50 once the prompt is over 100K tokens). Estimates, not bills.
- **Several runs at once** -- ports allocate predictably (8722, 8723, ...),
  `cctrace ps` lists every live one, and the title's menu switches between
  them.
- **Session continuity** -- `cctrace -- --continue` (or `--resume`) picks up
  where a previous traced run left off: every Claude Code request carries its
  session id on the wire, so cctrace finds the earlier runs' traces in the log
  dir by exact match and merges them in. Old turns keep their tokens, timing,
  and wire links instead of rendering as bare history; merged requests are
  hidden and shown with the `earlier runs` toggle. `--fresh` opts out; `--with FILE`
  force-merges any trace file.
- **Offline snapshots** -- the saved `.html` embeds the full trace and renders
  the same UI with no server.
- **Live line** -- at the bottom of a live session: what the run is doing now
  (thinking, writing, which tool), how long the prompt cache still holds, how
  fast the reply comes (`≈` while it streams, see
  [performance](performance.md)), how soon it began, the model, and what the
  account has used of its limits.
- **A link to a session** -- `/s/<session id>` on any running cctrace opens
  that session, in whichever run has it, live or saved. If none has it, the
  page says so.
- **Stays fresh** -- a daily background check against npm (never blocks
  startup, fail-soft) offers new releases with an `upgrade now? [y/N]`
  prompt on interactive runs; declining snoozes that version. The `...` menu
  shows the running version and a newer one when it exists. Opt out with
  `--no-update-check` or `CCTRACE_NO_UPDATE_CHECK=1`.
