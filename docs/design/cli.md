# cctrace CLI — trace-management command reference

(Moved verbatim from CLAUDE.md 2026-07-30. The cctrace skill at
skills/cctrace/SKILL.md teaches agents to drive the CLI; `cctrace --help`
has the terse form. Keep this in sync when the CLI surface changes.)

Every trace-reading command defaults to the current project's store dir
(`<data-dir>/traces/<project-key>/`, docs/design/store.md); `--dir DIR`
names another; a legacy `./.cctrace` still holding traces is read
alongside (captures never write there; housekeeping acts on it too, in
place, headed per dir). clean/merge/compress/purge/compact also take
`--all` (every project dir in the store, output headed per dir).

```bash
cctrace view                              # no target: list traces newest-first and
                                          # pick one (TTY prompt, Enter = newest;
                                          # non-TTY prints the list and a hint).
                                          # Rows are IDENTITY-first — client · sid8 ·
                                          # "first prompt…" · size · age — joined from
                                          # the registry (firstPrompt stamped at capture
                                          # time via server onPrompt) with a bounded
                                          # head-read fallback (peekTrace: head bytes
                                          # only, small archives decompressed, big ones
                                          # skipped) for pre-0.25 traces
cctrace view latest                       # reopen the newest trace directly
cctrace view <file|session-id|fragment>   # reopen a trace in the web UI: serves it
                                          # from the live web server (registers in
                                          # the instance registry, mode "view").
                                          # The page reads as a DOCUMENT (PageMeta.mode
                                          # "view" -> IS_VIEW/IS_READING in ui.ts):
                                          # status chip says "view" never live/offline,
                                          # conversation opens at the top, no auto-tail
                                          # — the WS stays as the data channel only
                                          # (--port N; --serve = legacy alias)
                                          # Traces STREAM in (traceLines in
                                          # src/history.ts: plain/.zst/.gz, line by
                                          # line, never the whole file as one string)
                                          # and the page FOLDS (src/fold.ts): every
                                          # pair of the session reaches it; request
                                          # bodies a later request re-sent fold to
                                          # compact's stub (rule 1), then the oldest
                                          # surviving bodies fold past a 32 MB body
                                          # budget (rule 2, VIEW_BYTES). Nothing is
                                          # dropped — a served page fetches a stub's
                                          # bytes back from /view/<run-id>/pair/<id>.
                                          # A session id folds newest file first (one
                                          # budget; SCAN_BYTES = 8 GB decoded caps the
                                          # scan, the notice names files left unread)
cctrace view <target> --full              # every byte inline, unfolded (a 708 MB
                                          # session is then a 257 MB page — the
                                          # reason the fold exists)
cctrace view <target> --html              # write a snapshot .html instead (shareable;
                                          # folded, so a multi-GB session is ~30 MB)
cctrace view <target> --slice a..b        # narrow to a slice window first (the @a..b
                                          # of a slice deep link) — with --html this
                                          # is the small shareable artifact
cctrace view <target> --tail              # follow the trace file live (tail -f the
                                          # .jsonl: poll + complete-lines-only via
                                          # followTrace in src/view.ts; mode "tail" —
                                          # live UI behavior + a "tail" status chip;
                                          # the deva case: a sibling container shares
                                          # the .jsonl but not the capture's port)
cctrace clean [--all] [--yes]             # rm regenerable .html + 0-byte traces + orphaned
                                          # .tmp of an interrupted atomic write (idle > 1h)
cctrace merge [--prune] [--all] [--yes]   # one deduped session-<id>.jsonl per session
                                          # (whole-dir sweep; every capture run already
                                          # merges its OWN session at exit — and archives
                                          # the result, see below)
cctrace compress [--older-than N] [--all] [--yes]
                                          # --yes first finishes any exit seal an
                                          # earlier run's helper left undone (seal-*.json
                                          # in the data dir idle > 10 min: archive, merge,
                                          # sweep — folded per project dir), then plans.
                                          # zstd archive: streamed file-to-file, level 9
                                          # with a 128MB window (87x on session traces,
                                          # ~1GB/s), decode-verified before the plain
                                          # source goes; view reads .zst/.gz directly.
                                          # Every capture run archives its own trace at
                                          # exit (--no-compress opts out) and sweeps
                                          # plain leftovers of killed runs in its dir
                                          # (minted names only, idle > 24h, not a live-
                                          # registered file — recorded or store-mapped), so
                                          # this is the whole-dir / whole-store catch-up
cctrace purge [--drop|--keep CATS] [--yes]# drop categories (default telemetry,tokens,external)
cctrace compact [--zstd] [--yes]          # fold redundant bodies: superseded messages request
                                          # bodies -> stubs (longest per thread-epoch kept
                                          # full; session view renders identically), noise
                                          # cats -> meta-only except first/last/largest/
                                          # slowest/errors; never deletes pairs. Few request
                                          # bodies to stub on Claude Code 2.1.289+ traces:
                                          # thread continues carry deltas, never stubbed
cctrace spec [target] [--out F] [--md]    # observed-wire catalog from saved traces: endpoints,
             [--diff CATALOG.json]        # methods, header NAMES, body field SHAPES (types +
                                          # presence counts), SSE event types, content block
                                          # and delta types, streamed payload shapes —
                                          # observations
                                          # with provenance (samples, first/last seen, client
                                          # UAs), never inferred truth (no OpenAPI guessing;
                                          # a projection can derive from the catalog later).
                                          # Values redacted by design except negotiation
                                          # headers (content-type, anthropic-version, each
                                          # anthropic-beta flag) and model ids — regression-
                                          # tested. No target =
                                          # every trace in the dir. --diff prints what changed
                                          # vs a saved catalog: endpoints, request/response
                                          # header names and allowlisted values, request/
                                          # response/SSE field paths, model ids, statuses
                                          # ("+ request header anthropic-beta = afk-mode-
                                          # 2026-01-31") — the wire changelog behind
                                          # thevibeworks/claude-code-http-spec. Catalog
                                          # format 2; a format-1 catalog diffs with noise
cctrace ps [--json]                       # runs going on now (title, project, page; pids in --json)
cctrace history [--limit N | --all]       # global run log: every traced run (live + past),
          [--json]                        # newest first, across all projects sharing the
                                          # data dir; rows whose trace file doesn't resolve
                                          # here (another container's, never adopted) dim
cctrace insights [--since 7d] [--scan]    # windowed usage aggregates across every project:
          [--json]                        # runs/tokens/est cost by day/project/client, the
                                          # heaviest sessions (fast: registry exit stats);
                                          # --scan streams the window's traces for the wire
                                          # truth — cache read/write split, per-model,
                                          # per-session, the quota % the client polled.
                                          # --json is the cctrace-insights skill's input
cctrace store [--json]                    # the store: root, one row per project (size,
                                          # traces + plain count, newest, path from the
                                          # project.json marker), total, and the reclaim
                                          # commands — "where did 73 GB go" in one screen
cctrace title [target] [--dir DIR | --all] [--force] [--json]
                                          # the DATA side of session naming: list the
                                          # sessions that still need a name, each with
                                          # its spine digest (human prompts + agent FINAL
                                          # answers, main chat only — no tool calls, no
                                          # sub-agents). --json is the cctrace-title
                                          # skill's input; the model work is that skill
                                          # (subagent fan-out), never cctrace
cctrace title set <session-id|key> "<title>" [--dir DIR]
                                          # record one title (atomic); titles.json per
                                          # store dir, shown in dashboard/history/picker/
                                          # header
cctrace account [--json]                  # whose quota the runs of 30 days spent: email, plan,
                                          # runs, tokens, cost, what was used of each limit at
                                          # the last reply, projects live on it. All off the
                                          # wire (src/account.ts), nothing to configure
cctrace perf [target] [--json | --chunks] [--dir DIR]
                                          # how fast the model calls were (first output,
                                          # tokens/s, gaps) and what tracing them cost,
                                          # per model; every part of a run, one pair at a
                                          # time (src/perf-report.ts, docs/performance.md)
cctrace doctor [target] [--json] [--show KEY] [--peak] [--step ID] [--thread K] [--dir DIR]
                                          # the DATA side of context health: the main
                                          # thread's latest request window (exact — the
                                          # body, or a thread continue's chain) read as its six
                                          # categories + the attention split (task /
                                          # overhead / work); the system prompt by
                                          # markdown section; tool schemas with the ones
                                          # the thread never called (per MCP server);
                                          # harness injections recurring vs one-off (an
                                          # instructions block sized per file); tool
                                          # results by tool, errors, the largest; the
                                          # duplicates — exact groups, near pairs by
                                          # line-set Jaccard, the same file/command
                                          # asked again; the timeline (peak vs model
                                          # window, compactions, cache hit + bumps by
                                          # cause, injections by producer); and the
                                          # findings fixed DOCTOR_RULES fire, each with
                                          # its rule. --show KEY prints the text behind
                                          # any item (sys:N, sys:N/M, tool:NAME, inj:T,
                                          # res:T, user:T, dup:HASH). No target = the
                                          # caller's own trace when it runs under cctrace
                                          # (CCTRACE_TRACE_FILE), else latest. --json is
                                          # the cctrace-doctor skill's input (src/doctor.ts)
cctrace export [target] [--jsonl] [--out FILE] [--dir DIR]
                                          # the session as an artifact: the markdown
                                          # transcript (every human prompt + assistant
                                          # answer in full, one line per tool call with
                                          # its result, harness injections folded to one
                                          # line each, thinking omitted, times UTC —
                                          # src/transcript.ts, what the live server's
                                          # /api/session.md serves) or --jsonl = the
                                          # merged wire pair set of the whole session
                                          # (every run, deduped, viewer-only markers
                                          # stripped — what merge would write). Default
                                          # target as for doctor; stdout unless --out
cctrace adopt [DIR...] [--scan ROOT] [--rebase FROM=TO] [--copy] [--zst] [--yes]
                                          # move legacy ./.cctrace dirs into the store: no
                                          # DIR = cwd's + every legacy dir the registry
                                          # knows (dirname of tombstone logFiles) that
                                          # resolves here; --scan walks a tree (depth 8,
                                          # skips node_modules/.git/...). Moves traces,
                                          # archives and .html; same-fs = rename, EXDEV =
                                          # copy + size check + unlink; skips live-
                                          # registered files, files written < 2 min ago,
                                          # and names already in the store; re-points
                                          # registry entries; rmdir's an emptied legacy
                                          # dir. --rebase FROM=TO: legacy dirs mounted
                                          # from another machine under FROM belong to
                                          # projects at TO there — keys, markers, the
                                          # live check and re-pointing use that machine's
                                          # paths (the shared registry records them).
                                          # --copy: sources stay (re-runnable; names the
                                          # store already holds are skipped, .html is
                                          # not mirrored). --zst: plain traces arrive as
                                          # <name>.jsonl.zst, streamed + decode-verified.
                                          # Dry-run by default
cctrace --version                         # print version (+ newer version if known)
```
