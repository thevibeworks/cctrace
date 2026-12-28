---
name: cctrace
description: >
  Trace, inspect, and replay Claude Code's HTTP traffic with cctrace — a
  TLS-intercepting tracer with a live web UI. Use this skill whenever the user
  wants to see what Claude Code sends over the wire (system prompts, tools,
  token usage, cache hits, cost, usage limits, errors), debug a Claude Code
  session ("why did it do that", "what did the agent see", "why is my cache
  hit rate low", "how much did that session cost"), capture API traffic for a
  bug report, replay or share a captured session, work with saved .jsonl
  traces (view, clean, merge, compress), or find which port a running cctrace
  instance is on. Also use it when the user mentions cctrace, trace files in
  the trace store (or a legacy .cctrace/ dir), MITM-capturing Claude traffic, tracing a third-party
  ANTHROPIC_BASE_URL provider, or tracing the codex / grok / kimi / opencode CLIs.
---

# cctrace — trace Claude Code's HTTP traffic

cctrace wraps the Claude Code CLI, captures every request/response pair to
`trace-<ts>.jsonl` in the trace store (`~/.local/share/cctrace/traces/<project-key>/`,
one dir per project cwd, archived to `.jsonl.zst` at exit), and serves a
live web UI (requests list, reconstructed conversation, session replay,
cost estimates).

Repo: https://github.com/thevibeworks/cctrace · npm: `@thevibeworks/cctrace`

## Run a traced session

```bash
cctrace                          # wrap claude, capture everything, open live UI
cctrace -- --continue            # everything after -- goes to claude verbatim
cctrace -- -p "explain this"     # traced print-mode run
cctrace --mode base-url          # lightweight: /v1/messages only, no CA setup
cctrace -s                       # static: no live server, just files
cctrace --no-open                # don't auto-open the browser
cctrace --dir path/to/logs       # trace dir (default: the project's store dir)
cctrace --fresh                  # don't merge prior traces of a continued session
cctrace --no-auto-merge          # don't fold this run into session-<id>.jsonl at exit
cctrace --no-compress            # leave the trace plain .jsonl at exit (default: .jsonl.zst)
cctrace --live-bodies full       # keep every request body in the live server (default: folded)
cctrace --live-body-mb 128       # live request-body budget in MB (default: 64)
cctrace --upstream-retry 0       # disable the 30s retry window for pre-send model failures
cctrace --perf summary           # stream timings per call, without the per-chunk list (default: chunks)
cctrace --version                # print version (+ newer version if known)
cctrace --no-update-check        # skip the daily npm version check / prompt
cctrace codex -- exec "..."      # trace the OpenAI Codex CLI instead
cctrace grok -- -p "..."         # trace the Grok CLI
cctrace kimi                     # trace the Kimi Code CLI (all non-Claude use mitm)
cctrace opencode -- run "..."    # trace opencode across all its providers
```

To answer "why was this slow" or "is it the tracer", run `cctrace perf [target] --json`:
per model, first output, tokens per second, gaps between chunks and the time spent in
cctrace, no content. `--chunks` gives one CSV row per chunk. `CCTRACE_REQUIRED_PROXY=http://host:port`
makes a run fail rather than leave that proxy. Fields and limits: [performance](https://github.com/thevibeworks/cctrace/blob/main/docs/performance.md).

A traced session tells its child processes where the capture lives: the
spawned CLI (and its statuslines, hooks, and nested agents) sees
`CCTRACE_TRACE_FILE` (the .jsonl being written), plus `CCTRACE_SERVER_PORT`
and `CCTRACE_INSTANCE_ID` when a live server is running. An agent that finds
these in its environment is running under cctrace and can open its own live
UI at `http://localhost:$CCTRACE_SERVER_PORT/trace`.

Two gotchas worth knowing before suggesting commands:

- **`-p` position matters**: before `--` it is cctrace's port; after `--` it is
  Claude's print mode.
- **A leading `--` is eaten by bun** when running via `bunx` / `bun run` /
  `bun link` — `cctrace -- --continue` only works from the compiled binary
  (`make install` puts it in `~/.local/bin`). Workaround for bun-run installs:
  put any cctrace flag before the `--`.

## Capture modes (auto-selected; force with --mode)

| Mode | Sees | Setup | When |
|---|---|---|---|
| `mitm` (default for native claude) | ALL Anthropic traffic: messages, OAuth usage/credits, MCP registry, telemetry | auto-generates a CA under `~/.local/share/cctrace/mitm/`, trusted via `NODE_EXTRA_CA_CERTS` (claude itself) + a combined system+mitm bundle in `SSL_CERT_FILE`/`CURL_CA_BUNDLE`/`REQUESTS_CA_BUNDLE` (its subprocesses) | full picture — usage limits, credits, everything |
| `base-url` | `/v1/messages` only (OAuth/usage bypass `ANTHROPIC_BASE_URL`) | none | quick conversation/token debugging; NOT the first-party wire (Claude Code treats the base URL as a gateway: no message threads, other betas) |
| `node` | legacy fetch injection | repo sources | npm-installed (non-native) claude only |

`cctrace --print-ca` prints the CA cert path (for trusting it elsewhere).
The MITM proxy is designed to never take down the wrapped session; if a page
of the UI dies, Claude keeps running.

**Side effect to expect**: while a session runs under mitm, that shell's
`HTTPS_PROXY` points at cctrace. Since 0.10 the exported CA bundle makes
curl/gh/python/go subprocesses verify fine; a tool that ignores those vars
(or a pre-0.10 cctrace) still fails TLS against the minted certs — run it
with `HTTPS_PROXY="" https_proxy=""` prefixed.

## The web UI

Prints as `Live UI: http://localhost:<port>/trace` (8722 by default — TRAC on a phone keypad; concurrent
instances land on 8723, 8724, ...). `GET /s/<sid8>` (0.40+) is the short
session jump, the link a statusline can afford to print: it goes to that
session at its newest turn, in whichever run has it, live or saved (0.58+; before
that, a server without the session showed its own newest one). `/s` alone is
the newest session. `GET /api/where?sid=` answers the same as JSON. Build the
link from `CCTRACE_SERVER_PORT`, the port this run really got, never from the
port that was asked for: on a busy host the run walks on to the next free one.

One bar on top: `project / title` (click it for the full project path,
session id and trace path, and to switch to another live run), the tabs
Session / Context / Requests / Runs, the run's totals, and a `...` menu.
A step has an address, `3.4` = ask 3, step 4, printed the same way in every
view. The step picked in one view is the step the others open on.

Hash routes, for links you hand to a human:

| Link | Opens |
|---|---|
| `/trace` | Session if the trace has a conversation, else Requests |
| `/trace#/session/<sid8>` | that session (`/s/<sid8>` is the short form) |
| `/trace#/session/<sid8>/~3.4` | that ask and step, selected |
| `/trace#/session/<sid8>/@<pair-id>` | replay paused at that moment |
| `/trace#/session/<sid8>/@<a>..<b>` | replay narrowed to a slice |
| `/trace#/p/<pair-id>` | one request: headers, bodies, conversation |
| `/trace#/requests` | the request table |
| `/trace#/context/<sid8>[/=stream or /=events]` | the context window |

- **Session**: the conversation. Asks have a ground; the agent's work is one
  line per step and opens to the calls and results; the final answer is in
  full with a receipt (steps, errors, time, cost). The number in the margin
  opens the request behind a step. The outline lists asks, steps, subagents
  under the step that spawned them, compactions, rewinds, superseded
  exchanges, failed requests and model changes. Text the CLI sends with role
  "user" (recaps, reminders, skill bodies, status lines) is never shown as the
  human; the kind that repeats every step is hidden behind a count. Subagents
  link to the Task/Agent call that spawned them (Workflow subagents only when
  exactly one Workflow call was open); title generation, probes and side
  queries are "side requests". Claude Code 2.1.289+ sends most steps as
  message-thread continues; each step's window is rebuilt from the chain.
- **Requests**: a table grouped by ask: what the model did, model and effort,
  tokens in/out, cached share, cost, first token, time. Background categories
  (telemetry, bootstrap, oauth, MCP registry, count tokens, external) start
  hidden behind a counted `show`; the text filter searches them anyway. When
  something seems missing here, look at that count first. `select` + `purge`
  deletes requests from the page AND the `.jsonl` (no undo; server side
  `POST /api/purge {ids:[...]}`).
- **Context**: "what is eating the window". One column per request, with that
  step's time and cost under it; the balance for the pinned step (billed
  tokens, share of the model's window, six categories, heaviest tool schemas,
  money, quota); then Window (an icicle, width is tokens), Stream (every
  record in order) or Events (injections, compactions, cost bumps, model and
  tool changes). Click pins, drag selects a range, wheel zooms, a pick opens
  the inspector. Estimates carry `≈` beside provider-reported tokens.
- **Replay** (in Session): `Space` plays, arrows step the thread (shift: every
  request), `[` `]` go ask to ask, `End` returns to the live edge. Shift+drag
  on the tape cuts a slice; `export` downloads a page holding exactly those
  requests, the small artifact for a bug report.
- **Runs** (`/dashboard` on any live port): every live and finished run by
  title, newest first, filtered by text, workspace and account
  (`#runs?q=&live&ws=&acct=`). Past runs open at
  `/view/<run-id>`. A live row has a two-step **stop** (a capture run ends
  like Ctrl-C and seals its trace). **Storage** shows bytes by state and
  archives. JSON: `/api/instances` (live), `/api/runs` (finished), `/api/store`;
  actions: `POST /api/instances/stop {id[,force]}`, `POST /api/store/archive`
  (`{"dir":...}` for one project, `{"cancel":true}` to stop).

`cctrace account --json` says which account each run spends and what was left
of its limits.

For an agent the fetchable forms are better than the page:
`GET /api/session.md?sid=<full-sid>` (transcript),
`GET /api/session.jsonl?sid=<full-sid>` (its requests, what `cctrace merge`
writes), `GET /api/spec.md` / `.json` (the wire spec), `GET /api/snapshot.html`.

Keys: `?` lists them. `/` finds, `Esc` closes the innermost, `j` `k` walk,
`Enter` opens, `[` hides the outline.

The `.jsonl` trace is the durable artifact — `cctrace view` reopens it in the
same UI anytime. Live runs no longer write a snapshot `.html` at exit (big
sessions produced multi-hundred-MB files); `cctrace view <target> --html`
renders one on demand, and static mode (`-s`) still writes one, since the
snapshot is its whole point.

### Recovering a response the user stopped in the CLI

cctrace keeps capturing after the CLI aborts a request, so the partial reply
up to the stop point is saved. To find it: in the Requests list, look for the
row with a **"stopped early"** warn chip (the wire pair has `resp.truncated:
true`); open it, and the assembled partial reply renders in the detail
conversation like any other response. The detail Headers → General also shows
a "stopped early" row. Use this when the user says "it cut off / I hit Esc —
what did the model actually send?".

## Saved traces

Subcommands read traces on disk — no proxy, no Claude spawn. They default to
the current project's store dir (`--dir DIR` names another; the housekeeping
five also take `--all` = every project in the store); a legacy `./.cctrace`
that still holds traces is read alongside. The housekeeping commands
(clean/merge/compress/purge/compact) are **dry-run by default**; add `--yes`
to apply.

```bash
cctrace view                              # list traces newest-first, pick one
                                          # (TTY: Enter = newest; non-TTY: list only)
cctrace view latest                       # reopen the newest trace directly
cctrace view <file|session-id|fragment>   # reopen a trace in the web UI (serves
                                          # it locally; Ctrl-C stops; --port N)
cctrace view <target> --full              # every byte unfolded (default: every pair,
                                          # with re-sent request bodies folded to stubs
                                          # + a notice; a served page fetches a stub's
                                          # bytes back on "load the original")
cctrace view <target> --html              # write a snapshot .html instead
                                          # (shareable; folded, so ~30 MB for a
                                          # multi-GB session)
cctrace view <target> --slice a..b        # narrow to a slice window (the @a..b of a
                                          # slice deep link); with --html = small artifact
cctrace view <target> --tail              # follow a RUNNING capture's trace live from
                                          # another terminal/container (tail -f the .jsonl)
cctrace clean [--yes]                     # rm regenerable .html + 0-byte traces + orphaned .tmp
cctrace merge [--prune] [--yes]           # one deduped session-<id>.jsonl per session —
                                          # the whole-dir sweep. Every capture run already
                                          # merges its own session at exit (--no-auto-merge
                                          # opts out), so a resumed session is one file
cctrace compress [--older-than N] [--yes] # zstd archive (view reads .zst/.gz directly)
cctrace purge [--drop CATS] [--yes]       # drop categories (default telemetry,tokens,external)
cctrace spec [target] [--out F] [--md] [--diff F]  # observed-wire catalog: endpoints, header
                                          # names, body field shapes, SSE events + block/delta
                                          # types + payload shapes with sample counts and
                                          # first/last-seen; values redacted except
                                          # negotiation headers (each anthropic-beta flag) +
                                          # model ids. No target = all traces in the dir.
                                          # --diff vs a saved catalog = what changed on the
                                          # wire (headers both ways, beta flags, models,
                                          # request/response/SSE fields, events)
cctrace compact [--zstd] [--yes]          # fold redundant bodies (-95%+ before Claude Code
                                          # 2.1.289; on threaded traces few request bodies
                                          # stub, continues are deltas): superseded request
                                          # bodies stub, noise collapses to meta; the session
                                          # view renders identically, no pair is deleted
cctrace ps [--json]                       # runs going on now: title, project, page (--json: pids, trace file, session)
cctrace history [--limit N | --all] [--json]  # global run log: every traced run (live +
                                          # past), newest first, across all projects; dimmed
                                          # rows are another container's (trace not here)
cctrace insights [--since 7d] [--scan] [--json]  # windowed usage aggregates, all projects:
                                          # runs/tokens/est cost by day/project/client +
                                          # heaviest sessions; --scan adds the wire truth
                                          # (cache split, per-model, quota polls). The
                                          # cctrace-insights skill reasons over --json
cctrace store [--json]                    # the store: root path, one row per project (size,
                                          # traces, newest), total — where the disk went
cctrace title [--force] [--json]           # list sessions needing a name + their spine
                                          # digest (human prompts + agent finals, no
                                          # tools/sub-agents). Naming is the cctrace-title
                                          # skill (subagent fan-out), not cctrace itself
cctrace title set <id> "<title>" [--dir DIR]  # record one title; titles.json per store
                                          # dir, shown everywhere a run is listed
cctrace doctor [target] [--json] [--show KEY] [--peak]  # context health of ONE session: the
                                          # latest window's composition (system prompt by
                                          # section, tool schemas + never-called ones,
                                          # harness injections recurring vs one-off, your
                                          # words, tool results by tool), duplicates
                                          # (exact / near / the same file or command asked
                                          # again), the timeline (peak, compactions, cache)
                                          # and rule-fired findings. --show KEY prints any
                                          # item's text. No target = YOUR OWN trace when
                                          # you run under cctrace. The cctrace-doctor
                                          # skill reasons over --json
cctrace export [target] [--jsonl] [--out F]  # the session as an artifact: markdown
                                          # transcript (prompts + answers in full, one
                                          # line per tool call, injections folded) or
                                          # --jsonl = the merged wire pairs of the whole
                                          # session. Default target as for doctor
cctrace adopt [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst] [--yes]
                                          # move legacy ./.cctrace dirs into the store
                                          # (no DIR: this project's + every one the registry
                                          # knows; --scan walks a tree; --rebase keys dirs
                                          # mounted from another machine by that machine's
                                          # paths; --copy keeps sources, --zst archives on
                                          # the way in; dry-run by default)
```

Where traces live (0.41+): `~/.local/share/cctrace/traces/<project-key>/`
(`CCTRACE_DATA_DIR` / `--data-dir` moves the whole data dir), one dir per
project cwd named the way Claude Code names `~/.claude/projects/` entries,
with a `project.json` marker holding the exact path. Live runs write plain
`.jsonl`; at exit the run archives it (and any `session-<sid8>.jsonl` it
merged) to `.jsonl.zst` — every reader opens both. Reclaim space with
`cctrace clean --all`, `cctrace compress --all`, or by deleting a project's
dir. Design: docs/design/store.md.

Note for agents: plain `cctrace view` (and `view <target>`) starts a server
and blocks — run it in the background, pass an explicit target (non-TTY
no-target runs only print the trace list), or use `--html --no-open` when
you just need the file.

Capture scope (0.16+): only first-party hosts (plus pinned telemetry sinks,
base-url env hosts, and `--intercept-host` extras) are decrypted. Everything
else — npm, github, apt, remote MCP servers — passes through as an opaque
tunnel logged as one meta pair (host + byte counts, category External).
`--capture-external` restores decrypt-everything for debugging (external
bodies over 64KB are summarized with byte counts, not stored — enroll a
host with `--intercept-host` for its full payloads).
`--bypass-host HOST` (repeatable) goes the other way: the host is appended
to the traced child's NO_PROXY, so that one tool talks direct with its
normal non-proxy behavior — for tools that misbehave when any proxy is
present (wrangler swaps HTTP stacks); costs only that host's audit line.

`cctrace ps` answers "which port is my other session on?" — every live run
registers itself (heartbeat + port-probe verified, works across containers
sharing a data dir), and the default port walk 8722..8821 is swept for
instances the registry lost, so the listing reflects what actually serves.
In the UI, clicking the title in the bar lists the other live runs.
`cctrace history` answers "what did I trace recently?" — the same registry's
tombstones as a global timeline; open any row with `cctrace view <SESSION>`.

If you (the agent) are yourself running under cctrace — `CCTRACE_TRACE_FILE`
/ `CCTRACE_SERVER_PORT` in your env say so — `cctrace doctor` with no target
diagnoses the context window YOU are running in (what your window holds,
what is duplicated, which schemas you never call), and `cctrace export`
dumps your own session. See docs/agent-awareness.md:
your HTTPS goes through a local tracing proxy, and the one caveat that
matters is that some tools behave differently behind proxy env vars
(wrangler swaps undici's dispatcher; its timeout overrides need the proxy
vars unset too). Bypass for ONE command with
`env -u HTTPS_PROXY -u https_proxy <cmd>`; never unset globally.

## Reading a trace programmatically

One JSON object per line, schema (`src/types.ts`):

```jsonc
{
  "id": "…",                      // stable pair id (replay deep links use it)
  "request":  { "timestamp": 1751778030.123,  // SECONDS
                "method": "POST", "url": "…", "headers": {…}, "body": {…} },
  "response": { "timestamp": …, "status": 200, "headers": {…},
                "body": {…},      // JSON responses
                "bodyRaw": "…",   // streamed SSE text (assemble events from data: lines)
                "truncated": true // present iff upstream died mid-stream
              },                  // null when no response arrived
  "duration": 1234,               // ms
  "client": "claude",             // who produced it: claude|codex|grok|kimi|opencode (0.13+)
  "prior": "trace-…jsonl"         // present iff merged from a previous run
}
```

Since 0.55 a line on disk stores only what is new. Large request content an
earlier line already holds (`messages`, `input`, `tools`, `system`,
`instructions`) is named by number, and the line starts with a `packed`
object. Ids, urls, headers, small body fields and responses are always there
as plain JSON. For request content, never read the file directly; let cctrace
write the pairs out:

```bash
cctrace export t.jsonl --jsonl > full.jsonl      # every pair in full, all parts of the run
```

A long run is several files (`trace-<ts>.part001.jsonl.zst`, ...). Name the
run, `trace-<ts>`; cctrace opens its parts.

Useful jq one-liners (these work on either form):

```bash
jq -r 'select(.request.url | contains("/v1/messages")) | .request.body.model' t.jsonl
jq 'select(.response.status >= 400)' t.jsonl                     # failures
jq -r '.request.body.metadata.user_id // empty' t.jsonl | head   # session id JSON
jq -r '.request.body.thread.type // empty' t.jsonl | sort | uniq -c   # create vs continue
```

Since Claude Code 2.1.289 a `/v1/messages` body is usually NOT the
window: a `thread: {type: "continue", previous_message_id}` request
carries only the messages added since the response it names, and no
tools. The window is the chain back to the thread's `create`, linked by
response ids (`message_start.message.id` in `bodyRaw`). The Context view,
Sessions and `cctrace doctor` rebuild it; reading `.request.body.messages`
yourself gives you the delta.

The Claude Code session id lives in `request.body.metadata.user_id` (a JSON
string with a `session_id` field) — that's how cctrace stitches `--continue`
runs together. Codex and grok carry theirs in request headers instead
(`session-id` / `x-grok-session-id`; thread ids in `thread-id` /
`x-grok-conv-id`) — cctrace reads those too, so continuity, the Session
view (threads/turns/tool folds), categories (oauth/usage/mcp/telemetry/
bootstrap instead of one External blob), and models.dev-based cost chips
all work for codex/grok traces the same as for Claude. Kimi Code
(`api.kimi.com/coding/v1/chat/completions`, OpenAI Chat Completions) carries
no thread id on the wire — its threads reconstruct from the first user
prompt's signature — but K3 sends the session id in the request body
(`prompt_cache_key: "session_<uuid>"`, stable across compaction and
`--resume`), so cross-run continuity and the Session view work the same;
its auto-compactions render as boundary markers, and coding-plan models
price as estimates at the equivalent pay-per-token (moonshotai) rates.
opencode is multi-provider — the wire shape of each request picks its
dialect, so Anthropic- and OpenAI-shaped calls in one session both
reconstruct; OpenCode Zen gateway calls (`opencode.ai/zen`) carry the
session id in the `x-opencode-session` header (`ses_…`), giving the same
cross-run continuity, and custom provider hosts enroll automatically from
`opencode.json(c)` `baseURL` entries.

## Privacy — treat traces as sensitive

Every pair is redacted at capture (`src/redact.ts`): auth headers masked to
first-10/last-4, OAuth tokens/credential fields masked in bodies and URLs.
Identity ids (session/user/device UUIDs) stay UNMASKED by default — they're
workflow identity, and sid-keyed features depend on them; `--redact-ids`
(or CCTRACE_REDACT_IDS=1) masks them for traces that leave the machine,
along with everything Claude Code sends in
`safeguards[].classifier_context` except its version, platform,
permission mode and boolean flags (name, home, cwd, git state, paths).
But **conversation content is captured
verbatim** — file contents, secrets pasted into chat, everything Claude saw.
Traces live outside the repo (the store under `~/.local/share/cctrace/`);
never commit a legacy `.cctrace/` dir (the repo's .gitignore already excludes
it), and review a snapshot before sharing it.
