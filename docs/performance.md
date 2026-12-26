# Streaming performance

Where did the time of a model call go: the network and the provider, the
stream itself, or cctrace?

## In the browser

Open a model call (click its number in Session, or its row in Requests). Its
**Timing** section shows the call as four stretches:

- **before fetch**: reading the client's request and decoding the trace's copy
- **to headers**: the network, the proxy and the provider, up to the response headers
- **to first output**: up to the first text, shown thinking or tool input.
  Thinking the provider does not show happens in here
- **streaming**: from there to the end

and **in cctrace**: the time before fetch, plus what every chunk spent between
arriving and being handed on.

The line under it says how many chunks came and whether any gap between two of
them reached 250ms. Open it for the two plots: the gaps on top, the time in
cctrace below, on the same chunk axis but each with its own scale. Drag the
slider, or use the arrow keys on it, to read one chunk.

## In the terminal

```sh
cctrace perf                      # this run, or the latest
cctrace perf 3f9a12c4             # a session, across its runs
cctrace perf trace.jsonl.zst      # a file, with every part of a long run
cctrace perf --json               # every metric
cctrace perf --chunks > c.csv     # one row per chunk, numbers only
```

The table is per model. Failed, cut short and cancelled calls are counted and
left out. Calls recorded before 0.56 have first output, duration, speed and
sizes, and no chunk figures.

The last line, `cctrace itself`, is what the capture process used over the run:
CPU, peak memory, bytes written. It shows for a finished run whose trace is
complete, not for a session across runs or for a copied file.

**Tokens per second** is output tokens over the time from first output to the
end. Two things would make it lie, so they are left out: thinking that was
billed but never shown (it was over before the first output), and replies that arrived within 250ms of their first output (a buffer
being emptied, not a speed). A provider that holds a longer reply back and then
sends it at once still shows as a high p99, so read the median. Codex calls that
show a summary of their reasoning have no speed: nothing on the wire says when
the reasoning ended.

To compare two runs, keep the input size, cache state, effort, output length and
route the same, and look at the number of calls before the percentiles.

## What is recorded

| Option | In the trace |
| --- | --- |
| `--perf chunks` (default) | Timings per call, and every chunk up to 4,096 a call |
| `--perf summary` | Timings per call |
| `--perf off` | First byte and first token only, as before 0.56 |

`CCTRACE_PERF` sets the default. Measured on four real traces, chunks add 0.6
to 1.3% to the live file and 1.8 to 2.9% to the archive. Timings hold numbers
only, never content. They exist for model calls captured with `mitm` or
`base-url`; opaque tunnels and `--mode node` have none.

## Pinning the proxy

`CCTRACE_REQUIRED_PROXY=http://host:port` sends everything the run forwards
through that proxy, or fails: model calls, retries and tunnels. `NO_PROXY` is
ignored, and `--bypass-host` and `--mode node` are refused. The agent's own tools
still reach `localhost` directly.
Use it when a direct connection must never happen, and to keep both sides of a
comparison on one route.

It pins what cctrace forwards. It cannot say where the proxy itself sends the
traffic, and it does not control programs that ignore proxy settings.

## What tracing costs

[bench/stream.py](../bench/stream.py) replays fixed streams through a traced and
an untraced client in a container without network, and compares every request
and response byte for byte. Median time added over untraced, 36 paired rounds,
Linux arm64, with the 95% interval:

| Request | Case | First output | Whole call |
| --- | --- | ---: | ---: |
| 8 KiB | paced | 1.19ms (0.57 to 1.81) | 1.31ms (0.65 to 1.90) |
| 16 KiB | one 320ms pause | 1.05ms (0.68 to 1.64) | 1.81ms (1.11 to 2.13) |
| 256 KiB | one burst | 1.23ms (1.08 to 1.45) | 0.79ms (0.69 to 1.09) |
| 3 MiB | paced | 7.26ms (6.55 to 8.11) | 7.11ms (5.95 to 8.32) |

A large request costs more because it is read whole before it is forwarded.
Recording the timings (`chunks` against `off`) made no difference these rounds
could show.

```sh
make build
docker run --rm --network none -v "$PWD/dist:/b:ro" -v "$PWD/bench:/s:ro" IMAGE \
  python3 /s/stream.py --rounds 12 --arm now=/b/cctrace --arm off=/b/cctrace:off
```

IMAGE needs Python 3 and OpenSSL. The script refuses to run where there is a
network.

## The fields

`response.perf`, version 1. Offsets are microseconds on a monotonic clock that
starts when the request reaches cctrace's handler, after the client's CONNECT
and TLS handshake.

| Field | Meaning |
| --- | --- |
| `bodyReadUs`, `decodeUs` | Durations inside `dispatchUs`: reading the client's body, decoding the copy for the trace |
| `dispatchUs`, `headersUs`, `attempts` | When the fetch started, when headers came, how many attempts that took |
| `firstByteUs` | First chunk |
| `firstTokenUs`, `firstTokenChunk`, `firstTokenEnqueueUs` | The chunk that completed the first non-empty text, thinking or tool input: when it came, its number (from 1), when it was handed on |
| `endUs` | End of the stream |
| `chunks`, `drained`, `cancelled` | Chunks handed on; chunks read only for the trace after the client hung up |
| `gapUs` | Between two chunks arriving |
| `pullUs` | From handing a chunk on until the next one was asked for |
| `holdNs` | From a chunk arriving until it was handed on (nanoseconds) |
| `stalls`, `stallUs` | Gaps of at least `stallUs` (250ms). The wait for the first chunk is not one |
| `scanUs`, `captureUs`, `sinkWaitUs`, `redactUs` | Work that delays nobody: looking for the first output after a chunk was handed on; after the end, assembling, waiting for the socket, redacting |
| `samples` | Four numbers per chunk: arrival (µs), bytes, hold (ns), pull (µs) |

Distributions carry `total`, `max`, `sd` (for gaps, the jitter) and `p50`, `p95`,
`p99`. Past 4,096 chunks the totals, maxima and gap counts still cover the whole
stream and the percentiles are left out.

What the numbers cannot say:

- A chunk is one read. It can hold several events or part of one, so chunks are
  not tokens.
- A gap is a symptom: a slow model, a network stall and a busy event loop look
  the same from here.
- "Handed on" is not "received". The socket and the client's own reading come
  after this clock.
- Durations are of the body as fetched. Headers, TLS and TCP overhead are not in
  the byte counts.
