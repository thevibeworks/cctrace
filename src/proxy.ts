import { categorizeUrl } from "./categorize";
import { redactCapture } from "./redact";
import { StreamMeter, type PerfMode } from "./performance";
import { extractEffort } from "./summarize";
import { bodyTimings, captureTee, decodeBodyForTrace, recordAfterStream, type StreamTap } from "./stream";
import { createUpstream, UpstreamError } from "./upstream";
import type { TracePair, TraceStart } from "./types";

export interface ProxyConfig {
  port?: number;
  targetHost?: string;
  targetScheme?: string;
  onPair: (pair: TracePair) => void;
  /**
   * A model call was forwarded and has no response yet — the live "thinking
   * now" signal, carrying the id the eventual pair will have. Fail-soft: a
   * throwing sink can never cost the forward.
   */
  onStart?: (start: TraceStart) => void;
  /** The reply of a started model call began to stream. */
  onStream?: (id: string, tap: StreamTap) => void;
  logAll?: boolean;
  retryMs?: number;
  perf?: PerfMode;
}

export interface ProxyServer {
  port: number;
  stop: () => void;
  flush: () => Promise<void>;
  pairCount: () => number;
}

export function startProxy(config: ProxyConfig): ProxyServer {
  let pairCount = 0;
  const scheme = config.targetScheme ?? "https";
  const targetHost = config.targetHost ?? "api.anthropic.com";
  const logAll = config.logAll ?? true;
  const pending = new Set<Promise<void>>();

  // Single redaction choke point — no pair reaches a sink unredacted.
  const forward = createUpstream({ retryMs: config.retryMs });
  const onPair = (pair: TracePair) => forward.record(() => config.onPair(redactCapture(pair)));

  // Live state, not a pair: only a MESSAGES-category request is a "the model
  // is thinking" moment (a count_tokens probe is not). Same predicate the
  // pair's category comes from; fail-soft, the hint never costs the request.
  const emitStart = (id: string, method: string, url: string, ts: number, body: unknown) => {
    if (!config.onStart || categorizeUrl(url) !== "messages") return;
    try {
      const model = body && typeof body === "object" && "model" in body && typeof body.model === "string" ? body.model : undefined;
      const effort = extractEffort(body) || undefined;
      config.onStart({ id, url, method, ts, model, effort });
    } catch {}
  };

  const server = Bun.serve({
    port: config.port ?? 0,
    // Only the traced client talks to it, and it forwards what it is sent.
    hostname: "127.0.0.1",
    // Bun's 10s idleTimeout default kills long requests (/compact waits
    // longer than that for its first byte). 0 disables it.
    idleTimeout: 0,

    // A handler failure must degrade to one failed request, quietly — Bun's
    // default prints a multi-line error over Claude's TUI.
    error: (err) => new Response(`cctrace capture error: ${err.message}`, { status: 502 }),

    async fetch(req) {
      const startNs = Bun.nanoseconds();
      const url = new URL(req.url);
      const targetUrl = `${scheme}://${targetHost}${url.pathname}${url.search}`;
      const shouldLog = logAll || url.pathname.includes("/v1/messages");
      const startTime = Date.now();
      const modelCall = categorizeUrl(targetUrl) === "messages";
      const meter = shouldLog && modelCall && config.perf !== "off" ? new StreamMeter(startNs, config.perf ?? "chunks") : undefined;
      // Minted before the forward so the live `start` event and the pair that
      // eventually lands carry the SAME id (see mitm.ts).
      let captureId = "";
      if (shouldLog) {
        pairCount++;
        captureId = `${Date.now()}_${pairCount.toString(36)}`;
      }

      const reqHeaders: Record<string, string> = {};
      req.headers.forEach((v, k) => { reqHeaders[k] = v; });
      reqHeaders["host"] = targetHost;
      reqHeaders["accept-encoding"] = "identity";

      let reqBody: unknown = null;
      let fwdBody: Uint8Array | null = null;
      if (req.body && req.method !== "GET" && req.method !== "HEAD") {
        // Raw bytes for the upstream, decoded copy for the trace — a text
        // round trip corrupts compressed request bodies (see mitm.ts).
        const readAt = meter?.us() ?? 0;
        fwdBody = new Uint8Array(await req.arrayBuffer());
        const decodeAt = meter?.us() ?? 0;
        if (shouldLog) reqBody = decodeBodyForTrace(fwdBody, reqHeaders["content-encoding"]);
        if (meter) {
          meter.bodyReadUs = decodeAt - readAt;
          meter.decodeUs = meter.us() - decodeAt;
        }
      }
      const reqBytes = fwdBody && fwdBody.length ? { bodyBytes: fwdBody.length } : {};

      const fetchHeaders = { ...reqHeaders };
      delete fetchHeaders["content-length"];

      let upstreamRes: Response;
      if (shouldLog) emitStart(captureId, req.method, targetUrl, startTime / 1000, reqBody);
      try {
        if (meter) meter.dispatchUs = meter.us();
        upstreamRes = await forward.fetch(targetUrl, {
          method: req.method,
          headers: fetchHeaders,
          body: fwdBody,
          redirect: "follow",
          signal: req.signal,
        }, modelCall, meter);
        if (meter) meter.headersUs = meter.us();
      } catch (err) {
        if (shouldLog) {
          onPair({
            id: captureId,
            request: {
              timestamp: startTime / 1000,
              method: req.method,
              url: targetUrl,
              headers: reqHeaders,
              body: reqBody,
              ...reqBytes,
            },
            response: null,
            ...(err instanceof UpstreamError ? { error: err.detail } : {}),
            duration: Date.now() - startTime,
            loggedAt: new Date().toISOString(),
          });
        }
        return new Response(err instanceof UpstreamError ? err.message : "cctrace: upstream transport failed", {
          status: 502, headers: { "x-cctrace-error": "upstream-transport" },
        });
      }

      const fwdHeaders = new Headers(upstreamRes.headers);
      fwdHeaders.delete("content-encoding");
      fwdHeaders.delete("content-length");

      if (!upstreamRes.body) {
        // Empty-body success (204/304). Record it so the trace is complete.
        if (shouldLog) {
          onPair({
            id: captureId,
            request: {
              timestamp: startTime / 1000,
              method: req.method,
              url: targetUrl,
              headers: reqHeaders,
              body: reqBody,
              ...reqBytes,
            },
            response: {
              timestamp: Date.now() / 1000,
              status: upstreamRes.status,
              headers: Object.fromEntries(fwdHeaders.entries()),
            },
            duration: Date.now() - startTime,
            loggedAt: new Date().toISOString(),
          });
        }
        return new Response(null, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: fwdHeaders,
        });
      }
      if (!shouldLog) {
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: fwdHeaders,
        });
      }

      const { stream: clientStream, captured } = captureTee(upstreamRes.body, { meter, onTap: modelCall && config.onStream ? (tap) => config.onStream!(captureId, tap) : undefined });
      const resStatus = upstreamRes.status;
      const resHeaders = Object.fromEntries(fwdHeaders.entries());
      const ct = upstreamRes.headers.get("content-type") || "";

      const capture = captured.then(({ text, complete, bytes, firstByteAt, firstTokenAt }) => {
        let resBody: unknown = undefined;
        let resBodyRaw: string | undefined = undefined;

        try {
          if (ct.includes("application/json")) {
            resBody = JSON.parse(text);
          } else {
            resBodyRaw = text;
          }
        } catch {
          resBodyRaw = text;
        }

        const pair: TracePair = {
          id: captureId,
          request: {
            timestamp: startTime / 1000,
            method: req.method,
            url: targetUrl,
            headers: reqHeaders,
            body: reqBody,
            ...reqBytes,
          },
          response: {
            timestamp: Date.now() / 1000,
            status: resStatus,
            headers: resHeaders,
            ...(resBody !== undefined ? { body: resBody } : {}),
            ...(resBodyRaw !== undefined ? { bodyRaw: resBodyRaw } : {}),
            ...(bytes > 0 ? { bodyBytes: bytes } : {}),
            ...bodyTimings(startTime, meter, firstByteAt, firstTokenAt),
            ...(complete ? {} : { truncated: true }),
          },
          duration: Date.now() - startTime,
          loggedAt: new Date().toISOString(),
        };

        return recordAfterStream(pair, modelCall && pending.size <= 16, onPair);
      }).catch(() => {}).finally(() => {
        pending.delete(capture);
      });

      pending.add(capture);

      return new Response(clientStream, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: fwdHeaders,
      });
    },
  });

  return {
    port: server.port ?? 0,
    stop: () => server.stop(),
    // Race a cap so an abandoned capture can never hang exit.
    flush: () => Promise.race([
      Promise.all(pending),
      new Promise((r) => setTimeout(r, 5000)),
    ]).then(() => {}),
    pairCount: () => pairCount,
  };
}
