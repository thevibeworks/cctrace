# Capture modes and scope

cctrace auto-selects a capture mode based on your Claude install; override
with `--mode`.

| Mode | Captures | Setup |
|------|----------|-------|
| **`mitm`** (default, native binaries) | **The full first-party picture** -- messages, OAuth, usage/credits, MCP registry, telemetry | Auto-generates a CA; Claude trusts it via `NODE_EXTRA_CA_CERTS` |
| **`base-url`** | `/v1/messages` only | Zero -- just sets `ANTHROPIC_BASE_URL` |
| **`node`** (auto for npm/JS installs) | First-party via `fetch()` hook | Legacy; only works on non-native (JS) Claude |

A `base-url` capture is not the wire an untraced session sends. Pointing
`ANTHROPIC_BASE_URL` at cctrace makes Claude Code treat it as a gateway:
the 2.1.337 binary enables message threads for the first-party provider
only, and the changelog has it send other betas and tool-search settings
behind a custom base URL (2.1.304, 2.1.307). Use `mitm`, the default, when
the question is what Claude Code actually sends.

## Scope: include-list, tunnel by default

Capture scope is an include-list, decided per connection before any TLS
(Charles' SSL-proxying model): first-party hosts, the client's pinned
telemetry sinks, any `ANTHROPIC_BASE_URL`/`OPENAI_BASE_URL` host, codex
custom providers (every `model_providers.*.base_url` in
`$CODEX_HOME/config.toml`, read fail-soft), and
`--intercept-host` extras get real interception with per-host certs.
Everything else -- package registries, `gh` calls, apt -- passes through as
an **opaque tunnel** logged as one small row: host, bytes up/down, duration.
No forged certs for those hosts, so cert-pinning tools and system-trust
readers work through cctrace unchanged.

`--capture-external` restores decrypt-everything -- with external *bodies*
capped at 64KB (larger ones are summarized with exact byte counts;
url/status/headers/timing always stay), so an npm tarball or a token-authed
API response never lands in the trace. Enroll a host with `--intercept-host`
when you want its full payloads.

## How the proxy works

The proxy terminates TLS with an auto-generated leaf cert (Anthropic SANs),
forwards to the real API, and `tee`s the response stream so Claude gets bytes
immediately while cctrace captures a copy -- zero buffering of SSE responses.
Every captured pair is redacted before it reaches any sink.

We inject `HTTPS_PROXY` (to route traffic through us) and
`NODE_EXTRA_CA_CERTS` (which *appends* our CA to Bun's trust store, so Claude
trusts our leaf while public TLS still works).

Claude's subprocesses inherit `HTTPS_PROXY` too -- the bash tool's
`curl`/`gh`, python hooks, statusline scripts -- and `NODE_EXTRA_CA_CERTS`
means nothing to them, so they'd die on TLS verification. For them we build a
**combined bundle** (your system CAs + our CA -- the standard vars *replace*
the trust store, so the mitm cert alone would break every non-proxied
connection) and export it as `SSL_CERT_FILE`, `CURL_CA_BUNDLE`,
`REQUESTS_CA_BUNDLE`, and `NIX_SSL_CERT_FILE`. Proxied requests verify via
our cert, direct ones via the system CAs -- subprocesses never need to know
which path a request took.

We deliberately do **not** set `HTTP_PROXY` -- the front door only speaks
CONNECT and would break subprocess plain-`http://` calls. That's the kind of
bug that makes you question your life choices at 2 AM.

## Output

Every run writes into the store -- `~/.local/share/cctrace/traces/<project-key>/`,
one dir per project cwd (or `--dir`); see [docs/design/store.md](design/store.md):

- `trace-<timestamp>.jsonl` -- one request/response pair per line; content an
  earlier line holds is named by number (`cctrace export --jsonl` writes it out)
  (machine-readable), plain while the run is live and archived to
  `.jsonl.zst` at exit (40-90x smaller; `--no-compress` keeps it plain).
  That file IS the trace: `cctrace view` reopens it in the web UI anytime
  (it reads `.jsonl`, `.jsonl.zst`, and legacy `.jsonl.gz` alike),
  `cctrace view <target> --html` renders a shareable self-contained snapshot
  on demand (live runs stopped writing one at exit in 0.13 -- a 2-hour
  session rendered 400MB of HTML).
- `session-<sid8>.jsonl.zst` -- a session consolidated across runs by the
  exit auto-merge.
- Legacy `./.cctrace/` dirs from before 0.41 are still read for continuity
  and move into the store with `cctrace adopt`.
