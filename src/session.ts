import { parseSse, assembleAssistant, extractCallInfo, shortModel, extractSessionId, fmtCompact } from "./summarize";
import { pairCost } from "./pricing";
// A cycle by design (context.ts reads session.ts's helpers): only function
// declarations cross it, and the page inlines both files flat anyway.
import { ctxEffectiveBody } from "./context";
import {
  wireDialect,
  openaiInput,
  openaiCompleted,
  openaiBlocks,
  normalizeOpenaiTurns,
  openaiSystemText,
  openaiTools,
  openaiFirstUserText,
} from "./dialects/openai";

// Reconstruct Claude Code conversations from captured /v1/messages wire pairs.
//
// Each API request's window is the full conversation-so-far, so a session's
// last request per thread (the "spine") contains the whole history; the
// streamed response appended to it is the final assistant turn. Before
// Claude Code 2.1.289 the request body WAS that window. Since then most
// requests are message-thread continues that carry only the new messages
// and name the response they extend; their window is materialized from the
// chain (context.ts ctxEffectiveBody). Requests group into threads by the
// signature of their FIRST message (or their agent id, or the thread chain
// they continue): the main chat, subagent (Task) runs, and utility calls
// (quota probes, title generation) all have distinct first turns.
//
// Like categorize.ts/summarize.ts, every exported function is inlined into
// the web UI via toString() — keep them self-contained (cross-calls only to
// other inlined functions by name).

/**
 * The user-authored text of a message content: the first text block that is
 * NOT an injected <system-reminder> context block. Claude Code prepends the
 * same claudeMd / hook-context reminder to the first user message of EVERY
 * thread — main chat and all subagent runs alike — so anything keyed on
 * "first text block" sees the reminder, not the prompt.
 */
export function firstUserText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let fallback = "";
  for (const b of content) {
    if (!b || b.type !== "text" || typeof b.text !== "string") continue;
    if (!fallback) fallback = b.text;
    if (b.text.lastIndexOf("<system-reminder>", 0) !== 0) return b.text;
  }
  return fallback;
}

/** Stable signature of a thread's first message (djb2 over its user text —
 * never over the shared reminder prefix, which would collide every thread). */
export function threadSig(firstMessage: any): string {
  let s = firstUserText(firstMessage && firstMessage.content);
  if (!s) {
    try {
      const c = firstMessage && firstMessage.content;
      s = typeof c === "string" ? c : JSON.stringify(c) || "";
    } catch {
      s = String(firstMessage);
    }
  }
  s = s.slice(0, 400);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** Request messages[] -> turn objects with normalized block arrays. */
export function normalizeTurns(messages: any[]): any[] {
  const out: any[] = [];
  for (const m of messages || []) {
    if (!m) continue;
    const blocks =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : Array.isArray(m.content)
          ? m.content
          : [];
    const toolResultsOnly = blocks.length > 0 && blocks.every((b: any) => b && b.type === "tool_result");
    out.push({ role: m.role, blocks, toolResultsOnly, pairId: null, usage: null });
  }
  return out;
}

/** tool_use_id -> tool_result block, across all user turns of a thread. */
export function buildToolResultIndex(turns: any[]): Record<string, any> {
  const map: Record<string, any> = {};
  for (const t of turns || []) {
    if (!t || t.role !== "user") continue;
    for (const b of t.blocks || []) {
      if (b && b.type === "tool_result" && b.tool_use_id) map[b.tool_use_id] = b;
    }
  }
  return map;
}

/**
 * Capped content signature of a turn's blocks, comparable between a pair's
 * assembled response and a spine turn's packing (Claude Code packs replies
 * back verbatim). First non-empty text block wins; tool-only replies fall
 * back to the first tool_use name + input prefix. "" = nothing to compare
 * (errored/empty responses, stub metadata) — callers treat that as
 * unverifiable, never as a match.
 */
export function turnContentSig(blocks: any[]): string {
  for (const b of blocks || []) {
    if (b && b.type === "text" && typeof b.text === "string" && b.text.trim()) {
      return "t:" + b.text.trim().slice(0, 200);
    }
  }
  for (const b of blocks || []) {
    if (b && (b.type === "tool_use" || b.type === "server_tool_use")) {
      let inp = "";
      try {
        inp = JSON.stringify(b.input) || "";
      } catch {
        inp = "";
      }
      return "u:" + (b.name || "") + ":" + inp.slice(0, 160);
    }
  }
  return "";
}

/** Assistant content blocks from a pair's response (JSON body or SSE). */
export function responseBlocks(pair: any): any[] {
  if (wireDialect(pair) === "openai") {
    const done = openaiCompleted(pair);
    const out: any[] = [];
    for (const item of (done && done.output) || []) {
      for (const b of openaiBlocks(item)) out.push(b);
    }
    return out;
  }
  const r = pair && pair.response;
  if (!r) return [];
  if (r.body && Array.isArray(r.body.content)) return r.body.content;
  if (r.bodyRaw) return assembleAssistant(parseSse(r.bodyRaw));
  return [];
}

/**
 * The provider's id for a pair's response message ("msg_..."): the JSON
 * body's `id`, or the streamed `message_start.message.id`. Message threads
 * (Claude Code >= 2.1.289, beta message-threads-2026-08-12) chain requests
 * through it: a `continue` request names the response it extends in
 * `thread.previous_message_id`. Only the first SSE events are read (the id
 * rides the first one). Memoized on the pair, non-enumerable so it never
 * reaches a serialized page. "" when the pair has no such response.
 */
export function responseMessageId(pair: any): string {
  if (!pair || !pair.response) return "";
  if (typeof pair._rid === "string") return pair._rid;
  const r = pair.response;
  let id = "";
  if (r.body && typeof r.body === "object" && typeof r.body.id === "string") id = r.body.id;
  else if (typeof r.bodyRaw === "string") {
    const lines = r.bodyRaw.slice(0, 16384).split("\n");
    for (let i = 0, seen = 0; i < lines.length && seen < 4; i++) {
      const t = lines[i].trim();
      if (t.lastIndexOf("data:", 0) !== 0) continue;
      seen++;
      let ev: any = null;
      try { ev = JSON.parse(t.slice(5)); } catch { continue; }
      if (ev && ev.type === "message_start") {
        id = (ev.message && typeof ev.message.id === "string" && ev.message.id) || "";
        break;
      }
    }
  }
  try { Object.defineProperty(pair, "_rid", { value: id, writable: true, configurable: true }); } catch { /* frozen pair: no memo */ }
  return id;
}

/**
 * The response id a message-thread `continue` request extends
 * (`body.thread.previous_message_id`), or "" for every other request —
 * a `create`, a pre-thread full-history request, a non-model pair. Folded
 * stubs keep `thread`, so a folded continue still names its predecessor.
 */
export function threadPrevId(pair: any): string {
  const b = pair && pair.request && pair.request.body;
  const th = b && b.thread;
  return th && th.type === "continue" && typeof th.previous_message_id === "string" ? th.previous_message_id : "";
}

/**
 * A resolver over one pair set: pair id -> pair, and response message id ->
 * pair (responseMessageId), so `pairOf(thread.previous_message_id)` finds
 * the request a continue extends. The shape every `pairOf` argument in
 * context.ts takes; the page builds the same map incrementally.
 */
export function pairIndex(pairs: any[]): any {
  const m: Record<string, any> = {};
  for (const p of pairs || []) {
    if (!p || !p.id) continue;
    m[p.id] = p;
    const rid = responseMessageId(p);
    if (rid) m[rid] = p;
  }
  return (id: any) => (id && m[id]) || null;
}

/**
 * Group model-call pairs into conversation threads and reconstruct each
 * thread's turns from its spine request + streamed response. Handles both
 * wire dialects: Anthropic /v1/messages and OpenAI Responses (codex, grok) —
 * normalized into the same turn/block model. `wire` is the merged per-client
 * table from src/clients (embedded as CLIENT_WIRE in the page); it names the
 * thread-id header for labeled OpenAI pairs. Returns { threads } in wire
 * order; each thread: { key, kind, label, model, system, tools, pairIds,
 * turns, usage, agentOf?, compactions, rewound, unattributed, failed }
 * (failed: transport/HTTP-failed requests with the turn index where their
 * reply would have landed — the outline renders them as collapsed runs).
 */
export function buildSession(pairs: any[], wire?: any): any {
  const threads: any[] = [];
  const byKey: Record<string, any> = {};
  // Message threads (Claude Code >= 2.1.289, beta message-threads-2026-08-12):
  // a `continue` request carries only the messages new since the response
  // it extends (thread.previous_message_id); the provider holds the rest.
  // So a continue joins its predecessor's thread, its history length is
  // chain arithmetic (the predecessor's + its reply + its own messages),
  // and its window is read through ctxEffectiveBody, which materializes the
  // chain. pairOf resolves pair ids AND response ids over THIS pair set: a
  // predecessor that is not here leaves the continue unresolved (-1).
  const pairOf = pairIndex(pairs);
  const chainLen: Record<string, number> = {};
  const threadLen = (p: any): number => {
    const known = chainLen[p.id];
    if (known !== undefined) return known;
    const walk: any[] = [];
    const seen: Record<string, number> = {};
    let cur = p;
    let base = -1;
    for (;;) {
      const at = chainLen[cur.id];
      if (at !== undefined) { base = at; break; }
      const prevId = threadPrevId(cur);
      if (!prevId) { base = histLen(cur, "anthropic"); break; }
      if (seen[cur.id]) break;
      seen[cur.id] = 1;
      walk.push(cur);
      const prev = pairOf(prevId);
      if (!prev || !prev.request) break;
      cur = prev;
    }
    for (let i = walk.length - 1; i >= 0; i--) {
      const b = walk[i].request.body || {};
      // A folded continue's stub kept its delta length as historyLen.
      const delta = b._cctrace_stub ? (typeof b.historyLen === "number" ? b.historyLen : 0)
        : Array.isArray(b.messages) ? b.messages.length : 0;
      base = base < 0 ? -1 : base + 1 + delta;
      chainLen[walk[i].id] = base;
    }
    const len = chainLen[p.id];
    return len !== undefined ? len : -1;
  };
  // History length in normalized turns — the attribution index. Anthropic
  // messages map 1:1; OpenAI input[] folds (reasoning/tool items join turns).
  // Stubs (`cctrace compact` folded the superseded request body) remember
  // theirs in historyLen, so attribution survives compaction. -1 = a
  // continue whose chain is not on this page.
  const histLen = (p: any, dialect: string): number => {
    if (threadPrevId(p)) return threadLen(p);
    const b = p.request.body || {};
    if (b._cctrace_stub) return typeof b.historyLen === "number" ? b.historyLen : 0;
    return dialect === "openai" ? normalizeOpenaiTurns(openaiInput(b)).length : (b.messages || []).length;
  };
  // The window a request carried: its own body, or a continue's
  // materialized chain (null when the chain is not on this page).
  const windowOf = (p: any): any => (threadPrevId(p) ? ctxEffectiveBody(p, pairOf).body : p.request.body || {});
  const hdr = (p: any, name: string): string => String(((p && p.request && p.request.headers) || {})[name] || "");

  // Pass 1: every request's key. A message-thread continue inherits its
  // predecessor's (pass 2) — merged traces are not guaranteed wire order.
  const items: any[] = [];
  const keyOf: Record<string, string> = {};
  for (const p of pairs || []) {
    if (!p || !p.request) continue;
    const dialect = wireDialect(p);
    const req = p.request.body || {};
    const stub = !!req._cctrace_stub && (req.kind === "superseded" || req.kind === "budgeted") && req.historyLen > 0;
    let key = "";
    let cont = false;
    if (dialect === "anthropic") {
      // cc >= ~2.1.2xx stamps every sidechain request with a stable per-run
      // agent id — exact, collision-proof grouping, thread or not. Older
      // versions fall back to the first-user-text signature (a stub carries
      // its firstUserText, pre-extracted, so it keys identically to the
      // request it replaced). A continue's first message is a delta — never
      // a signature.
      const agentId = hdr(p, "x-claude-code-agent-id");
      const linked = !!threadPrevId(p);
      cont = !agentId && linked;
      if (!linked && !stub && (!Array.isArray(req.messages) || !req.messages.length)) continue;
      key = agentId ? "agent:" + agentId
        : cont ? ""
        : stub ? threadSig({ content: req.firstUserText || "" })
        : threadSig(req.messages[0]);
    } else if (dialect === "openai") {
      const rinput = openaiInput(req);
      if (!stub && !rinput.length) continue;
      // Thread identity is on the wire in a header (codex thread-id, grok
      // x-grok-conv-id — named by the client's wire table); Chat Completions
      // (kimi) carries none, so it always falls back to the first-user-text
      // signature — same path as a header-less Responses call.
      const w = wire && p.client ? wire[p.client] : null;
      const convId = (w && w.threadHeader && (p.request.headers || {})[w.threadHeader]) || "";
      key = convId ? "conv:" + convId
        : "osig:" + threadSig({ content: stub ? req.firstUserText || "" : openaiFirstUserText(rinput) });
    } else {
      continue;
    }
    // Threads are scoped WITHIN their session (session-tab design): two
    // sessions whose first message is identical (e.g. after /clear) must
    // never merge into one thread. "" = no session id — an honest bucket.
    const sid = extractSessionId(p, wire) || "";
    if (!cont) keyOf[p.id] = sid + "|" + key;
    items.push({ p, dialect, sid, cont });
  }

  // Pass 2: a continue takes the key of the request it extends — walked
  // back until a keyed request. A chain whose root is not on this page is
  // UNRESOLVED: it never opens a thread of its own while its session has a
  // conversation to hold it (pass 3).
  const pending: Record<string, any> = {};
  for (let at = 0; at < items.length; at++) {
    const it = items[at];
    if (!it.cont || keyOf[it.p.id]) continue;
    const walk: any[] = [];
    const seen: Record<string, number> = {};
    let cur = it.p;
    let key = "";
    let missing = "";
    for (;;) {
      const known = keyOf[cur.id];
      if (known) { key = known; break; }
      const prevId = threadPrevId(cur);
      if (!prevId || seen[cur.id]) { missing = cur.id; break; }
      seen[cur.id] = 1;
      walk.push(cur);
      const prev = pairOf(prevId);
      if (!prev || !prev.request) { missing = prevId; break; }
      cur = prev;
    }
    if (!key) {
      key = "?" + it.sid + "|" + hdr(it.p, "x-claude-code-request-class") + "|" + missing;
      if (!pending[key]) pending[key] = { sid: it.sid, cls: hdr(it.p, "x-claude-code-request-class"), at, missing };
    }
    for (const w of walk) keyOf[w.id] = key;
  }
  // Pass 3: an unresolved chain joins its session's conversation of the
  // same request class — the nearest one before it, else the nearest after
  // (a trace that opens mid-thread, then replays). Only when the session
  // has none does it stand alone, as ONE thread named for the missing link.
  for (const pk in pending) {
    const g = pending[pk];
    let target = "";
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const k = keyOf[it.p.id];
      if (!k || k.charAt(0) === "?" || it.sid !== g.sid || !it.p.request.body || !it.p.request.body.thread) continue;
      if (hdr(it.p, "x-claude-code-agent-id") || hdr(it.p, "x-claude-code-request-class") !== g.cls) continue;
      if (i < g.at || !target) target = k;
      if (i > g.at) break;
    }
    if (!target) target = g.sid + "|thread:" + g.missing;
    for (const it of items) if (keyOf[it.p.id] === pk) keyOf[it.p.id] = target;
  }
  // Pass 4: side queries. While a conversation is a message thread, its
  // non-thread full-history requests are not its steps — the summary
  // extractor re-sends the history with its own ask. The request-class
  // headers say so first (auxiliary / summary-extraction); with no hint
  // headers, the structure does (a non-thread request into an open thread).
  // They split into their own utility thread. Pre-thread traces never open
  // a thread, so their grouping is untouched.
  const chainOpen: Record<string, number> = {};
  const threadSessions: Record<string, number> = {};
  for (const it of items) {
    const k = keyOf[it.p.id];
    if (it.dialect !== "anthropic" || !k) continue;
    const body = it.p.request.body || {};
    if (body.thread) { chainOpen[k] = 1; threadSessions[it.sid] = 1; continue; }
    if (!chainOpen[k]) continue;
    const cls = hdr(it.p, "x-claude-code-request-class");
    const cls1p = hdr(it.p, "x-claude-1p-request-class");
    const noHints = !cls && !cls1p;
    if (cls !== "auxiliary" && cls1p !== "summary-extraction" && !noHints) continue;
    it.aux = cls1p === "summary-extraction" ? "summary extraction" : "side query";
    keyOf[it.p.id] = k + "|" + it.aux;
  }

  for (const it of items) {
    const p = it.p;
    const key = keyOf[p.id] || "";
    let t = byKey[key];
    if (!t) {
      t = { key, kind: "chat", label: "", model: "", dialect: it.dialect, sessionId: it.sid, reqs: [] };
      if (it.aux) t.aux = it.aux;
      byKey[key] = t;
      threads.push(t);
    }
    t.reqs.push(p);
    // t.model is finalized per-thread below (primary = most output tokens);
    // this is just a seed so threads whose every request errors still name
    // the model they asked for.
    const req = p.request.body || {};
    if (req.model && !t.model) t.model = req.model;
  }

  // /compact continuation reunification (2026-07-20 round 9): a full
  // /compact rewrites message[0] into the continuation summary ("This
  // session is being continued from a previous conversation..."), so the
  // continuation groups under a NEW sig — a separate thread for what the
  // user experiences as one conversation. Worse, the summary QUOTES old
  // Task dispatch prompts verbatim, so the agent-linker can false-claim
  // it as a subagent. Reunify: merge such a thread into the same
  // session's conversation that started before it and carries the
  // deepest history (the packing the summary was made from). No parent
  // (trace began mid-session) = stays standalone, today's behavior.
  const contPreamble = "This session is being continued from a previous conversation";
  // Kimi auto-compaction (devlog 2026-07-20, observed live): the packing
  // restarts with the original first user message — with LATER user text
  // merged in, so the sig fallback splits the thread — followed by the
  // working summary as a USER message opening with this harness preamble.
  // The summary is resent in every post-compaction request, so any full
  // (non-stub) request of the packing witnesses it.
  const kimiContPreamble = "The conversation so far has been compacted";
  const contOf = (t: any) => {
    if (t.dialect === "openai") {
      // Marker-gated on purpose: kimi subagents share the session id (pck)
      // and plausibly the system prompt, so structural signals alone could
      // false-claim a tail subagent. One compaction shape observed so far —
      // hold the stronger gate until codex/grok compactions are captured.
      const full = t.reqs.find((r: any) => !(r.request.body || {})._cctrace_stub);
      if (!full) return false;
      const items = openaiInput(full.request.body || {}).slice(0, 6);
      for (const it of items) {
        if (!it || it.type !== "message" || it.role !== "user") continue;
        for (const b of openaiBlocks(it)) {
          if (b && typeof b.text === "string" && b.text.lastIndexOf(kimiContPreamble, 0) === 0) return true;
        }
      }
      return false;
    }
    const b = t.reqs[0].request.body || {};
    const ft = b._cctrace_stub ? b.firstUserText || ""
      : Array.isArray(b.messages) && b.messages.length ? firstUserText(b.messages[0].content) : "";
    return ft.lastIndexOf(contPreamble, 0) === 0;
  };
  // Structural continuation signals (round 11): the preamble is harness
  // text that can change or be user-customized, so it is one vote, not
  // the gate. The stable structural facts: a continuation carries the
  // SAME system identity block as its parent (subagents and utilities
  // carry different system prompts — compare the first NON-billing
  // block, the leading x-anthropic-billing-header block mutates per
  // request), it starts smaller than the parent's deepest packing, and
  // the parent goes quiet FOREVER (a compacted conversation never
  // speaks again; a parent that spawned a subagent always resumes).
  const sysIdentity = (t: any) => {
    const sys = (t.reqs[0].request.body || {}).system;
    if (typeof sys === "string") return sys.slice(0, 200);
    if (!Array.isArray(sys)) return "";
    for (const blk of sys) {
      const s = (blk && blk.text) || "";
      if (typeof s === "string" && s && s.lastIndexOf("x-anthropic-billing-header", 0) !== 0) return s.slice(0, 200);
    }
    return "";
  };
  const sidechainish = (t: any) => {
    if ((t.reqs[0].request.headers || {})["x-claude-code-agent-id"]) return true;
    const sys = (t.reqs[0].request.body || {}).system;
    const sysText = typeof sys === "string" ? sys
      : Array.isArray(sys) ? sys.map((x: any) => (x && x.text) || "").join("\n") : "";
    return sysText.indexOf("cc_is_subagent=true") !== -1 || /You are (a Claude agent|an agent for Claude Code)/.test(sysText);
  };
  for (const t of threads) {
    if ((t as any)._merged || t.aux) continue;
    const pre = contOf(t);
    // openai threads reunify on the summary marker only (see contOf); the
    // structural path below stays anthropic-only until more shapes exist.
    if (t.dialect !== "anthropic" && !pre) continue;
    if (t.dialect === "anthropic" && !pre && sidechainish(t)) continue;
    const t0 = t.reqs[0].request.timestamp || 0;
    let parent = null;
    let best = -1;
    for (const p of threads) {
      if (p === t || (p as any)._merged || p.aux || p.sessionId !== t.sessionId || p.dialect !== t.dialect) continue;
      if ((p.reqs[0].request.timestamp || 0) >= t0 || contOf(p)) continue;
      let maxH = 0;
      for (const r of p.reqs) maxH = Math.max(maxH, histLen(r, p.dialect));
      if (maxH > best) { best = maxH; parent = p; }
    }
    if (!parent) continue;
    // Structural needs a REAL session id: in a no-sid trace (pre-0.13)
    // two sequential distinct conversations look exactly like parent +
    // continuation (same identity block, parent quiet, smaller start).
    const structural = !pre && t.dialect === "anthropic" && !!t.sessionId &&
      !!sysIdentity(t) && sysIdentity(t) === sysIdentity(parent) &&
      best > histLen(t.reqs[0], t.dialect) &&
      !parent.reqs.some((r: any) => (r.request.timestamp || 0) > t0);
    // The openai marker can be typed by a user verbatim; require the two
    // dialect-neutral structural facts too — a compacted parent never
    // speaks again, and the continuation starts smaller than its deepest
    // packing. A mid-session false-fire fails the quiet check.
    if (pre && t.dialect !== "anthropic" &&
      (best <= histLen(t.reqs[0], t.dialect) || parent.reqs.some((r: any) => (r.request.timestamp || 0) > t0)))
      continue;
    if (pre || structural) {
      // Stamp the merged requests: a continuation's packing is a REWRITE of
      // the parent's history (summary as msg[0] / merged first message), so
      // when one of these ends up as the post-spine tail, the boundary is a
      // compaction — unlike a same-sig truncation, which is a rewind.
      for (const r of t.reqs) { (r as any)._cont = true; parent.reqs.push(r); }
      // A marker-verified continuation is a KNOWN repack: the append fallback
      // below may trust it without the 10-turn-drop heuristic (a small
      // session's manual compact drops fewer).
      if (pre) (parent as any)._contMerged = true;
      (t as any)._merged = true;
    }
  }
  for (let i = threads.length - 1; i >= 0; i--) if ((threads[i] as any)._merged) threads.splice(i, 1);

  for (const t of threads) {
    // Spine: the request carrying the longest history (ties -> latest).
    // Stubbed requests can't rebuild turns, so they never anchor the spine
    // (compact keeps each epoch's longest request full for exactly this).
    // A message-thread continue competes with its CHAIN length and reads
    // its materialized window — never its delta; one whose chain is not on
    // this page cannot anchor.
    const lens: number[] = t.reqs.map((r: any) => histLen(r, t.dialect));
    const cands: number[] = [];
    for (let i = 0; i < t.reqs.length; i++) {
      if ((t.reqs[i].request.body || {})._cctrace_stub) continue;
      if (lens[i]! >= 0) cands.push(i);
    }
    cands.sort((a, b) => lens[b]! - lens[a]! || b - a);
    let spine = t.reqs[0];
    let spineLen = -1;
    let sreq: any = threadPrevId(spine) ? {} : spine.request.body || {};
    for (const i of cands) {
      const w = windowOf(t.reqs[i]);
      if (!w) continue;
      spine = t.reqs[i];
      spineLen = lens[i]!;
      sreq = w;
      break;
    }
    if (t.dialect === "openai") {
      const sinput = openaiInput(sreq);
      t.system = openaiSystemText(sinput) || null;
      t.tools = openaiTools(sreq);
      t.turns = normalizeOpenaiTurns(sinput);
    } else {
      t.system = sreq.system || null;
      t.tools = Array.isArray(sreq.tools) ? sreq.tools : [];
      t.turns = normalizeTurns(sreq.messages);
    }
    const rblocks = responseBlocks(spine);
    if (rblocks.length) t.turns.push({ role: "assistant", blocks: rblocks, toolResultsOnly: false, pairId: null, usage: null });
    t.compactions = [];

    // Packing epochs (auto-compact, 2026-07-20): /compact REPACKS history —
    // shorter, and REWRITTEN (old tool_use turns become text; only a recent
    // tail survives verbatim). The longest request (the spine) then predates
    // the newest turns: every post-compact exchange existed only in later,
    // shorter requests — invisible in the outline and falsely flagged as
    // superseded. If requests FOLLOW the spine in wire order, align the last
    // one's history against the spine's tail and append what comes after.
    // The anchor must be context-verified: boilerplate turns (system
    // notifications, recap prompts) have colliding sigs, so a candidate only
    // counts when its preceding turns match too. Append-only: no verified
    // anchor = no merge (a /rewind branch keeps its superseded class).
    const spineIdx = t.reqs.indexOf(spine);
    let lastReq = null;
    let lb: any = null;
    for (let i = t.reqs.length - 1; i > spineIdx; i--) {
      if ((t.reqs[i].request.body || {})._cctrace_stub) continue;
      lb = windowOf(t.reqs[i]);
      if (lb) { lastReq = t.reqs[i]; break; }
    }
    if (lastReq) {
      const lastHist = t.dialect === "openai"
        ? normalizeOpenaiTurns(openaiInput(lb))
        : normalizeTurns(lb.messages || []);
      const lsigs = lastHist.map((x: any) => turnContentSig(x.blocks));
      const ssigs = t.turns.map((x: any) => turnContentSig(x.blocks));
      // Frontier: the DEEPEST post-compact turn still present in the spine —
      // everything after it is genuinely new. Walk lastHist backwards; a
      // candidate must context-verify (2 comparable preceding turns aligned
      // 1:1 — empty sigs are wildcards: tool results, empty streams)
      // because boilerplate turns (system notifications, recap prompts)
      // collide on sig alone.
      let anchor = -1;
      let anchorSpine = -1;
      outer:
      for (let j = lastHist.length - 1; j >= 0; j--) {
        if (!lsigs[j]) continue;
        for (let i = ssigs.length - 1; i >= 0; i--) {
          if (ssigs[i] !== lsigs[j]) continue;
          let ok = true;
          let checked = 0;
          for (let k = 1; k <= 6 && checked < 2; k++) {
            if (i - k < 0 || j - k < 0) break;
            const a = ssigs[i - k];
            const b = lsigs[j - k];
            if (!a || !b) continue;
            if (a !== b) { ok = false; break; }
            checked++;
          }
          // A msg[0]-to-msg[0] match with zero verified context is no
          // match at all: msg[0]'s content sig is the injected
          // <system-reminder> prefix — identical for EVERY request in the
          // session — and that degenerate hit once claimed a rewind-to-
          // start as a fold (temp/20260722_wrong-session-trace). Anchors
          // elsewhere may legitimately verify zero neighbors (wildcard
          // tool results, start-of-packing) — the real compaction fixture
          // has one — so only the (0,0) unverified hit is rejected.
          if (ok && !(i === 0 && j === 0 && checked === 0)) {
            anchor = j;
            anchorSpine = i;
            break outer;
          }
        }
      }
      // Fold vs rewind (2026-07-22): a fold's surviving tail sits at
      // SHIFTED indices (anchorSpine > anchor — the history above it shrank
      // into a summary); a /rewind's shared content is a same-index PREFIX
      // (anchorSpine === anchor — nothing above it was rewritten). With no
      // anchor at all, a compaction-sized drop still splits two ways: a
      // merged continuation tail (_cont: msg[0] became the summary / a
      // merged first message — a KNOWN rewrite) is a full compact, while a
      // same-sig truncation can't be one — every observed compact shape
      // rewrites msg[0] and splits the sig. Same sig + no surviving tail =
      // the user rewound; the packing is a truncation, not a rewrite.
      const contTail = !!(lastReq as any)._cont || (t as any)._contMerged;
      let bmode = "";
      if (anchor >= 0) bmode = anchorSpine === anchor && !contTail ? "rewind" : "fold";
      else if (lastHist.length && (contTail || spineLen - lastHist.length >= 10)) bmode = contTail ? "rewrite" : "rewind";
      // A rewrite appends the whole packing (msg[0] is the new summary — a
      // real event); a no-anchor rewind skips its verbatim shared prefix
      // (at minimum msg[0], the thread sig) so the restart point isn't
      // duplicated below the boundary. Strict same-index walk: the first
      // non-matching or unverifiable turn stops it.
      let prefixDepth = 0;
      if (bmode === "rewind" && anchor < 0) {
        while (prefixDepth < lastHist.length && lsigs[prefixDepth] && ssigs[prefixDepth] && lsigs[prefixDepth] === ssigs[prefixDepth]) prefixDepth++;
      }
      const appendFrom = anchor >= 0 ? anchor + 1 : bmode === "rewind" ? prefixDepth : bmode ? 0 : lastHist.length;
      if (appendFrom < lastHist.length) {
        // The boundary is display data (session-tab round 10): the request
        // body sent to the API changed completely here. `at` = the first
        // post-compact turn's index. The wire witness is the first request
        // of the NEW packing — NOT merely the first request after the
        // spine: pre-compact stragglers (shorter ephemeral requests) can
        // sit between the spine and the real drop. Same-packing test:
        // no longer than lastReq's history, and for a full rewrite also
        // below the compaction-sized drop.
        let firstPost = lastReq;
        for (let i = spineIdx + 1; i < t.reqs.length; i++) {
          const r = t.reqs[i];
          if ((r.request.body || {})._cctrace_stub) continue;
          const len = histLen(r, t.dialect);
          if (len < 0) continue;
          if (len <= lastHist.length && (anchor >= 0 || len < spineLen - 9 || contTail)) { firstPost = r; break; }
        }
        t.compactions.push({
          at: t.turns.length,
          pairId: firstPost.id,
          fromTurns: spineLen,
          toTurns: histLen(firstPost, t.dialect),
          mode: bmode || "fold",
        });
        for (let i = appendFrom; i < lastHist.length; i++) t.turns.push(lastHist[i]);
        const lr = responseBlocks(lastReq);
        if (lr.length) t.turns.push({ role: "assistant", blocks: lr, toolResultsOnly: false, pairId: null, usage: null });
      }
    }

    // Per-turn attribution (devlog 2026-07-17): index-first, content-
    // verified. A request with n history turns produced the assistant turn
    // at index n — but Claude Code repacks history between requests
    // (ephemeral notice turns come and go), so the index can land on the
    // wrong turn. Verify the landing turn against the pair's own response;
    // scan for the true turn on mismatch; classify what matches nothing
    // (rewound vs unattributed) instead of dropping it silently.
    // claim strength: 1 = index-only (unverifiable pair), 2 = content-verified.
    // Compaction events: a history drop of 10+ turns below the running max
    // marks a repack (/compact rewrote history); ephemeral notice turns
    // wobble lengths by 1-3, and a /rewind steps back a few — never this
    // much. lastCompactIdx = the first request of the newest packing.
    let maxLen = 0;
    let lastCompactIdx = -1;
    for (let i = 0; i < t.reqs.length; i++) {
      const len = histLen(t.reqs[i], t.dialect);
      if (len < 0) continue;
      if (maxLen - len >= 10) lastCompactIdx = i;
      if (len > maxLen) maxLen = len;
    }
    const compactGate = lastCompactIdx >= 0 && spineIdx >= lastCompactIdx;
    const claimed: Record<number, number> = {};
    const callAt: Record<string, number> = {}; // tool call id -> its turn
    t.turns.forEach((x: any, i: number) => {
      if (x && x.role === "assistant") for (const b of x.blocks || []) if (b && b.type === "tool_use" && b.id) callAt[b.id] = i;
    });
    t.rewound = [];
    t.unattributed = [];
    t.failed = [];
    let knownAt = 0;
    for (let reqIdx = 0; reqIdx < t.reqs.length; reqIdx++) {
      const p = t.reqs[reqIdx];
      const idx = histLen(p, t.dialect);
      if (idx >= 0) knownAt = idx;
      // Transport/HTTP failures produced no reply and therefore no turn.
      // Collect them WITH their timeline position (idx = where the reply
      // would have landed) so the outline can show them as collapsed error
      // runs in order — a 429 retry storm used to claim the successful
      // retry's turn at strength 1 and dump 80+ orphan rows at the tail.
      // An unresolved continue's position is unknown: the last known one.
      if (!p.response || p.response.status >= 400) {
        t.failed.push({ pairId: p.id, at: idx >= 0 ? idx : knownAt, status: p.response ? p.response.status : 0 });
        continue;
      }
      const landing = t.turns[idx];
      const attach = (i: number, strength: number) => {
        t.turns[i].pairId = p.id;
        t.turns[i].usage = extractCallInfo(p);
        claimed[i] = strength;
      };
      const rsig = turnContentSig(responseBlocks(p));
      if (!rsig) {
        // Nothing to verify against (stubbed body's response was collapsed,
        // errored/empty stream): index attribution stays primary, but never
        // over a verified claim.
        if (landing && landing.role === "assistant" && (claimed[idx] || 0) < 2) attach(idx, 1);
        continue;
      }
      // A tool call carries its id into the history, whatever the client made
      // of its input or of the words around it.
      const byId = responseBlocks(p).map((b: any) => (b && b.type === "tool_use" && b.id ? callAt[b.id] : undefined)).find((i: any) => i !== undefined);
      if (byId !== undefined) {
        if ((claimed[byId] || 0) < 3) attach(byId, 3); // no likeness outranks it
        continue;
      }
      if (landing && landing.role === "assistant" && (claimed[idx] || 0) < 3 && turnContentSig(landing.blocks) === rsig) {
        attach(idx, 2);
        continue;
      }
      // Index landed wrong — find the reply in the spine, nearest turn
      // first, preferring unclaimed slots (identical short replies exist).
      let found = -1;
      let foundCost = Infinity;
      for (let i = 0; i < t.turns.length; i++) {
        const tt = t.turns[i];
        if (!tt || tt.role !== "assistant" || claimed[i] === 3) continue;
        if (turnContentSig(tt.blocks) !== rsig) continue;
        const cost = Math.abs(i - idx) + (claimed[i] ? 1000 : 0);
        if (cost < foundCost) {
          found = i;
          foundCost = cost;
        }
      }
      if (found >= 0) {
        if ((claimed[found] || 0) < 2 || !t.turns[found].pairId) attach(found, 2);
        continue;
      }
      // A side-query thread (pass 4) is one-shot calls, not one
      // conversation: a reply that is not the spine's never belonged to
      // it, so it is neither superseded nor unplaced.
      if (t.aux) continue;
      // The reply exists on the wire but nowhere in the spine's history: the
      // exchange was erased. Prefix-divergence decides the class — if the
      // pair's final history turn differs from the spine's packing at that
      // index, /rewind rewrote history (keep + mark, never lose); otherwise
      // we just can't place it.
      let cls = "unattributed";
      const body = t.dialect === "openai" ? p.request.body || {} : windowOf(p) || {};
      const hist = t.dialect === "openai"
        ? normalizeOpenaiTurns(openaiInput(body))
        : (Array.isArray(body.messages) ? normalizeTurns(body.messages) : []);
      if (hist.length) {
        const lastSig = turnContentSig(hist[hist.length - 1].blocks);
        const spineAt = t.turns[idx - 1];
        const spineSig = spineAt ? turnContentSig(spineAt.blocks) : "";
        // A pair from BEFORE a compaction can fail attribution merely
        // because the fold rewrote its exchange (indices shift, tool_use
        // turns become text) — that's repacking drift, not supersession.
        // The gate only matters when the spine itself is a post-compact
        // packing; against a contemporary spine the comparison is sound.
        const preCompact = compactGate && reqIdx < lastCompactIdx;
        if (!preCompact && lastSig && spineSig && lastSig !== spineSig) cls = "rewound";
      }
      if (cls === "rewound") t.rewound.push({ pairId: p.id, at: idx });
      else t.unattributed.push(p.id);
    }

    const agg = {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, requests: t.reqs.length,
      // Error metrics, reported separately (they mean different things):
      // wireErrors = the request itself failed (no response, HTTP 4xx/5xx,
      // or an in-stream error event); truncated = upstream died mid-stream;
      // toolErrors/toolUses = tool_result blocks flagged is_error, with the
      // denominator for a rate.
      wireErrors: 0, truncated: 0, toolErrors: 0, toolUses: 0,
      rewound: t.rewound.length, unattributed: t.unattributed.length,
    };
    // A thread is not one model: /model switches mid-session at will. Track
    // the set (model -> requests/tokens/cost); the thread's face model is
    // the one that did the most output work — last-used was the bug
    // (devlog 2026-07-17), not a rule.
    const models: Record<string, any> = {};
    for (const p of t.reqs) {
      const m = extractCallInfo(p);
      agg.input += m.input;
      agg.output += m.output;
      agg.cacheRead += m.cacheRead;
      agg.cacheWrite += m.cacheWrite;
      const c = pairCost(m);
      if (c) agg.cost += c.total;
      const r = p.response;
      if (!r || r.status >= 400 || m.error) agg.wireErrors++;
      if (r && r.truncated) agg.truncated++;
      const mid = (p.request.body || {}).model || m.model || "";
      if (mid) {
        const mm = models[mid] || (models[mid] = { requests: 0, input: 0, output: 0, cost: 0 });
        mm.requests++;
        mm.input += m.input;
        mm.output += m.output;
        if (c) mm.cost += c.total;
      }
    }
    t.models = models;
    let primary = t.model || "";
    let primaryOut = -1;
    for (const mid in models) {
      if (models[mid].output > primaryOut) {
        primary = mid;
        primaryOut = models[mid].output;
      }
    }
    t.model = primary;
    t.epochs = threadEpochs(t.turns);
    for (const turn of t.turns) {
      for (const b of turn.blocks || []) {
        if (!b) continue;
        if (b.type === "tool_use" || b.type === "server_tool_use") agg.toolUses++;
        else if (b.type === "tool_result" && b.is_error) agg.toolErrors++;
      }
    }
    t.usage = agg;

    if (t.dialect === "openai") {
      // Harness noise on the OpenAI wire: codex prewarm probes self-identify
      // in the x-codex-turn-metadata JSON header; grok recap utilities in
      // their conv id.
      const meta = (spine.request.headers || {})["x-codex-turn-metadata"] || "";
      const w2 = wire && spine.client ? wire[spine.client] : null;
      const conv = (w2 && w2.threadHeader && (spine.request.headers || {})[w2.threadHeader]) || "";
      if (String(meta).indexOf('"request_kind":"prewarm"') !== -1) {
        t.kind = "utility";
        t.label = "prewarm";
      } else if (String(conv).lastIndexOf("recap-", 0) === 0) {
        t.kind = "utility";
        t.label = "recap";
      }
    } else {
      // Utility classification: quota probes and title generation are harness
      // noise, not conversation.
      let sysText = "";
      const sys = sreq.system;
      if (typeof sys === "string") sysText = sys;
      else if (Array.isArray(sys)) sysText = sys.map((b: any) => (b && b.text) || "").join("\n");
      // Claude Code names its own side calls (x-claude-code-request-class):
      // in a message-thread session, a thread made only of "auxiliary"
      // requests is harness work, and so is a side query split off a
      // thread (pass 4 above). Pre-thread sessions keep their grouping.
      const auxOnly = !!threadSessions[t.sessionId] && !hdr(spine, "x-claude-code-agent-id") &&
        t.reqs.every((r: any) => hdr(r, "x-claude-code-request-class") === "auxiliary");
      if (t.aux) {
        t.kind = "utility";
        t.label = t.aux;
      } else if (sreq.max_tokens === 1) {
        t.kind = "utility";
        t.label = "quota probe";
      } else if (!t.tools.length && t.turns.length <= 2 && /concise[^.]*title|naming a coding session/i.test(sysText)) {
        t.kind = "utility";
        t.label = "title generation";
      } else if (t.tools.length === 1 && t.turns.length <= 2 && /performing a web search tool use/.test(sysText)) {
        // The WebSearch tool is a model call of its own, whose "prompt" the
        // client writes. It is work of the step that searched, not an ask.
        t.kind = "utility";
        t.label = "web search";
      } else if (auxOnly) {
        t.kind = "utility";
        t.label = hdr(spine, "x-claude-1p-request-class") === "summary-extraction" ? "summary extraction" : "side query";
      } else if (
        // Sidechain markers: the agent-id header (cc >= ~2.1.2xx) or the
        // billing block's cc_is_subagent flag. A sidechain must never compete
        // as "chat" — mainThread() picks chats.
        (spine.request.headers || {})["x-claude-code-agent-id"] ||
        sysText.indexOf("cc_is_subagent=true") !== -1
      ) {
        t.kind = "agent";
      } else if (/You are (a Claude agent|an agent for Claude Code)/.test(sysText)) {
        // The subagent SYSTEM PROMPT is only a hint now: Claude Code 2.1.27x
        // opens a headless top-level run (`claude -p`, the CI/scripted shape)
        // with the same line, so believing it alone leaves a whole session
        // with no chat thread and mainThread() falling back to a stray
        // one-request thread. Resolved after dispatch linking, below.
        t.sidechainHint = true;
      }
    }

    t.pairIds = t.reqs.map((p: any) => p.id);
    t.firstAt = t.reqs[0].request.timestamp || 0;
    t.lastAt = t.reqs[t.reqs.length - 1].request.timestamp || 0;
  }

  // Agent linking: a thread whose first user text matches a Task-style
  // tool_use prompt from another thread is that dispatch's subagent run.
  const dispatches: any[] = [];
  for (const t of threads) {
    for (const turn of t.turns) {
      if (turn.role !== "assistant") continue;
      for (const b of turn.blocks) {
        if (b && b.type === "tool_use" && /^(Task|Agent|TaskCreate)$/.test(b.name || "") && b.input && typeof b.input.prompt === "string") {
          dispatches.push({
            prompt: b.input.prompt,
            from: t.key,
            toolUseId: b.id || "",
            agentType: b.input.subagent_type || "",
            description: b.input.description || "",
          });
        }
      }
    }
  }
  for (const t of threads) {
    if (t.kind !== "chat" && t.kind !== "agent") continue;
    // The dispatch prompt lands verbatim as the subagent's first user text —
    // AFTER the injected reminder block, which firstUserText skips.
    let firstText = "";
    for (const turn of t.turns) {
      if (turn.role !== "user") continue;
      firstText = firstUserText(turn.blocks);
      break;
    }
    if (!firstText) continue;
    for (const d of dispatches) {
      if (d.from === t.key) continue;
      // One dispatch, one thread: parallel Tasks with IDENTICAL prompts
      // (fan-out on several models) would all match the first tool_use,
      // collapsing three spawns onto one id. Threads and dispatches both
      // walk in wire order, so first-unclaimed pairs them 1:1.
      if (d.claimed) continue;
      const head = d.prompt.slice(0, 300);
      if (firstText === d.prompt || firstText.indexOf(head) !== -1 || d.prompt.indexOf(firstText.slice(0, 300)) !== -1) {
        d.claimed = true;
        t.kind = "agent";
        t.agentOf = { thread: d.from, toolUseId: d.toolUseId, agentType: d.agentType, description: d.description };
        if (d.agentType || d.description) {
          t.label = "[" + (d.agentType || "agent") + "] " + (d.description || "");
        }
        break;
      }
    }
  }

  // Workflow subagents. The Workflow tool takes a script, not a prompt, so
  // there is no dispatch text to match — and none is inferred. A
  // workflow-subagent thread (x-claude-code-agent-type / request class
  // "workflow") attaches to a Workflow call only when exactly ONE such call
  // in its session is open across the thread's first request: emitted
  // before it, and not yet reported finished. Workflow launches in the
  // background (its tool_result arrives at once and closes nothing); the
  // harness reports the end as a <task-notification> naming the call's
  // tool_use id. Zero or several open = unlinked, labeled from the header.
  const isWorkflowAgent = (t: any) => t.kind === "agent" && !t.agentOf && t.reqs.length > 0 &&
    (hdr(t.reqs[0], "x-claude-code-agent-type") === "workflow-subagent" || hdr(t.reqs[0], "x-claude-code-request-class") === "workflow");
  if (threads.some(isWorkflowAgent)) {
    const calls: any[] = [];
    for (const t of threads) {
      if (t.kind === "utility") continue;
      for (const turn of t.turns) {
        if (turn.role !== "assistant") continue;
        for (const b of turn.blocks || []) {
          if (!b || b.type !== "tool_use" || b.name !== "Workflow" || !b.id) continue;
          // An unattributed call has no emit time: open from the start (it
          // can only make a bracket ambiguous, never claim one).
          const from = turn.pairId ? pairOf(turn.pairId) : null;
          calls.push({ t, id: b.id, at: from ? from.request.timestamp || 0 : -Infinity, end: Infinity });
        }
      }
    }
    const carries = (m: any, s: string) => {
      const c = m && m.content;
      if (typeof c === "string") return c.indexOf(s) !== -1;
      if (!Array.isArray(c)) return false;
      for (const b of c) if (b && typeof b.text === "string" && b.text.indexOf(s) !== -1) return true;
      return false;
    };
    for (const c of calls) {
      const tag = "<tool-use-id>" + c.id + "</tool-use-id>";
      for (const r of c.t.reqs) {
        const ts = r.request.timestamp || 0;
        const msgs = (r.request.body || {}).messages;
        if (ts <= c.at || ts >= c.end || !Array.isArray(msgs)) continue;
        for (const m of msgs) if (carries(m, tag) && carries(m, "<task-notification>")) { c.end = ts; break; }
      }
    }
    for (const t of threads) {
      if (!isWorkflowAgent(t)) continue;
      const t0 = t.reqs[0].request.timestamp || 0;
      const open = calls.filter((c: any) => c.t !== t && c.t.sessionId === t.sessionId && c.at <= t0 && t0 < c.end);
      if (open.length !== 1) continue;
      t.agentOf = { thread: open[0].t.key, toolUseId: open[0].id, agentType: hdr(t.reqs[0], "x-claude-code-agent-type") || "workflow", description: "" };
    }
  }

  // Resolve the legacy sidechain hints no dispatch claimed. A real sidechain
  // is a BRANCH of a conversation, so it never outweighs the conversation it
  // branched from: a hint that stays smaller than the trace's chat threads is
  // still a sidechain (old traces, where the Task dispatch never reached the
  // wire). A hint that dwarfs them is the conversation itself — a headless
  // `claude -p` run, whose own system prompt opens with the subagent line
  // while the only real "chats" in the trace are one-request harness probes.
  const hinted = threads.filter((t: any) => t.sidechainHint && t.kind === "chat");
  if (hinted.length) {
    let chatTurns = 0;
    for (const t of threads) {
      if (t.kind === "chat" && !t.sidechainHint) chatTurns = Math.max(chatTurns, t.turns.length);
    }
    const biggest = hinted.reduce((a: any, b: any) => (b.turns.length > a.turns.length ? b : a));
    const keep = biggest.turns.length > chatTurns ? biggest : null;
    for (const t of hinted) if (t !== keep) t.kind = "agent";
  }
  for (const t of threads) delete t.sidechainHint;

  for (const t of threads) {
    if (!t.label) {
      // The label names what the thread IS — a conversation of N turns.
      // The model is an attribute, not the identity (a thread can span
      // several via /model); it renders as its own chip in the UI.
      const n = t.turns.filter((x: any) => !x.toolResultsOnly).length;
      t.label = n + " turn" + (n === 1 ? "" : "s");
      // An agent no dispatch described still names its type on the wire.
      const type = t.kind === "agent" && t.reqs.length ? hdr(t.reqs[0], "x-claude-code-agent-type") : "";
      if (type) t.label = "[" + type + "] " + t.label;
    }
    delete t.reqs;
    delete t.aux;
  }

  return { threads };
}

/**
 * One-line preview of a user turn for the conversation outline: the first
 * text that is actually the user's — injected reminder blocks stripped,
 * local-command caveat/stdout wrappers skipped. A turn that is only a slash
 * command previews as the command itself ("/model"): that IS what the user
 * did. "" = nothing human to show.
 */
export function turnSnippet(blocks: any[]): string {
  let cmd = "";
  for (const b of blocks || []) {
    if (!b || b.type !== "text" || typeof b.text !== "string") continue;
    const s = b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    if (!s) continue;
    if (s.lastIndexOf("<local-command-caveat>", 0) === 0 || s.lastIndexOf("<local-command-stdout>", 0) === 0) continue;
    // Codex harness context rides user/developer messages ahead of (or
    // between) the human's prompts: AGENTS.md digest, environment context,
    // mode banners. Same wrapper list as openaiFirstUserText plus the
    // developer-side banners that arrive mid-session as harness turns.
    if (/^(# AGENTS\.md instructions|<environment_context>|<user_instructions>|<permissions instructions>|<collaboration_mode>|<plugins_instructions>|<multi_agent_mode>|<current_time_reminder>|<command_sessions>|<tools>|<user_info>)/.test(s)) continue;
    // Skill invocations expand to a harness block ("Base directory for
    // this skill: ..."); the human-meaningful preview is the command.
    if (s.lastIndexOf("Base directory for this skill", 0) === 0) continue;
    // Command/skill invocations arrive in BOTH orders on the wire:
    // /model puts <command-name> first, /codex:status and skill blocks
    // put <command-message> first — extract the name wherever it sits,
    // plus args when present ("/model claude-fable-5").
    if (s.lastIndexOf("<command-name>", 0) === 0 || s.lastIndexOf("<command-message>", 0) === 0) {
      const m = s.match(/<command-name>([^<]*)<\/command-name>/);
      if (m) {
        if (!cmd) {
          const a = s.match(/<command-args>([^<]*)<\/command-args>/);
          cmd = (m[1].trim() + " " + ((a && a[1]) || "").trim()).trim();
        }
        continue;
      }
    }
    // grok wraps what was typed; the words are the prompt, not the tag.
    const q = /^<user_query>\s*([\s\S]*?)\s*<\/user_query>$/.exec(s);
    if (q) return q[1]!;
    return s;
  }
  return cmd;
}

/**
 * The human's first real prompt in a request body — capture-time identity
 * for a trace (registry entries, the view picker). Walks the first user
 * messages through turnSnippet's harness filters; skips harness-authored
 * prompts (recap, tool loads) and the bare "quota" probe. "" when the pair
 * carries no genuine user text. Handles Anthropic/Chat Completions
 * messages[] and Responses input[] without importing the dialect layer —
 * only text-bearing blocks matter here.
 */
export function firstPromptOfPair(pair: any): string {
  const body = pair?.request?.body;
  if (!body || typeof body !== "object") return "";
  const msgs = Array.isArray(body.messages) ? body.messages
    : Array.isArray(body.input) ? body.input
    : [];
  // A continuation summary IS the first user message of a resumed trace —
  // real, but weak identity. Keep it only when no genuine prompt follows.
  const CONT = "This session is being continued from a previous conversation";
  let fallback = "";
  let checked = 0;
  for (const m of msgs) {
    if (!m || m.role !== "user") continue;
    if (++checked > 4) break; // identity lives at the front or not at all
    const raw = m.content;
    const blocks = typeof raw === "string"
      ? [{ type: "text", text: raw }]
      : Array.isArray(raw)
        ? raw.map((b: any) =>
            b && b.type === "input_text" && typeof b.text === "string"
              ? { type: "text", text: b.text } : b)
        : [];
    let s = turnSnippet(blocks);
    if (!s || s === "quota" || harnessPrompt(s)) continue;
    // Title-gen probes quote the whole conversation inside <session> tags —
    // what follows the tag IS the user's opening prompt, the identity we want.
    // The instructions after the closing tag are the harness's, not theirs.
    s = s.replace(/^<session>\s*/, "").replace(/<\/session>[\s\S]*$/, "").replace(/\s+/g, " ").trim();
    if (!s) continue;
    if (s.lastIndexOf(CONT, 0) === 0) {
      if (!fallback) fallback = s;
      continue;
    }
    return s;
  }
  return fallback;
}

/**
 * Model epochs: contiguous runs of a thread's visible turns answered by one
 * model, folded from attributed assistant turns. Presentation-level
 * sub-structure — thread identity stays the conversation (session-tab
 * design): a /model switch opens a new epoch, never a new thread. User
 * turns belong to the epoch of the assistant reply that answered them (the
 * prompt sent after a switch lands in the NEW epoch); unattributed
 * assistant turns extend the current epoch rather than guess a model.
 * from/to are visible-turn ordinals (toolResultsOnly rows fold away) — the
 * exact ordering the convo pane renders, so an epoch maps straight to the
 * Nth rendered turn.
 */
export function threadEpochs(turns: any[]): any[] {
  const eps: any[] = [];
  let cur: any = null;
  let pending = -1; // first visible non-assistant turn not yet claimed by a reply
  let vis = -1;
  for (const t of turns || []) {
    if (!t || t.toolResultsOnly) continue;
    vis++;
    if (t.role !== "assistant") {
      if (pending < 0) pending = vis;
      continue;
    }
    const m = (t.usage && t.usage.model) || "";
    const from = pending < 0 ? vis : pending;
    pending = -1;
    if (!cur) {
      cur = { model: m, from, to: vis };
      eps.push(cur);
    } else if (m && cur.model && m !== cur.model) {
      cur = { model: m, from, to: vis };
      eps.push(cur);
    } else {
      if (m && !cur.model) cur.model = m;
      cur.to = vis;
    }
  }
  // Trailing prompts with no reply yet (live tail) stay in the last epoch.
  if (cur && pending >= 0) cur.to = vis;
  return eps;
}

/** The thread to select by default: the chat thread with the most turns. */
export function mainThread(threads: any[]): any {
  let best = null;
  for (const t of threads || []) {
    if (t.kind !== "chat") continue;
    if (!best || t.turns.length > best.turns.length) best = t;
  }
  return best || (threads && threads[0]) || null;
}

/**
 * A file path as the reader knows it: workspace-relative when it sits under
 * ws (the traced CLI's working directory), ~-relative when it sits under a
 * home dir, untouched otherwise. Never lies — a path outside both stays
 * absolute.
 */
export function wsPath(p: any, ws?: any): string {
  const s = String(p || "");
  if (!s) return s;
  if (typeof ws === "string" && ws) {
    const w = ws.charAt(ws.length - 1) === "/" ? ws : ws + "/";
    if (s === ws || s === w) return ".";
    if (s.lastIndexOf(w, 0) === 0) return s.slice(w.length);
  }
  const hm = /^\/(?:home|Users)\/[^/]+(?=\/)/.exec(s);
  if (hm) return "~" + s.slice(hm[0].length);
  return s;
}

/**
 * Relativize every workspace-root / home-dir occurrence INSIDE arbitrary
 * preview text (a Bash command line, an intent description): the sidebar
 * shows "cd .cctrace && ls", not the full container path. Display-layer
 * only — fold bodies keep the literal wire text.
 */
export function wsRelText(s: any, ws?: any): string {
  let t = String(s || "");
  if (!t) return t;
  if (typeof ws === "string" && ws && ws !== "/") {
    const w = ws.charAt(ws.length - 1) === "/" ? ws.slice(0, -1) : ws;
    t = t.split(w + "/").join("");
    // bare root mentions (no trailing slash) read as "." — boundary-checked
    // so /path never eats /path-other
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(esc + "(?![\\w@.-])", "g"), ".");
  }
  t = t.replace(/\/(?:home|Users)\/[^/\s"']+\//g, "~/");
  t = t.replace(/\/(?:home|Users)\/[^/\s"']+(?![\w@.-])/g, "~");
  return t;
}

/**
 * The traced CLI's working directory, extracted from a request's system/env
 * text. Two precise shapes only (loose "directory" matching catches prose):
 * codex's <cwd>/path</cwd> environment tag, and Claude Code's line-anchored
 * env-block entry — on the real wire that line is bulleted
 * (" - Primary working directory: /path"), so one optional list marker is
 * allowed. Returns "" when absent — callers fall back to page metadata or
 * full paths, never a guess.
 */
export function cwdFromText(s: any): string {
  const t = String(s || "");
  let m = /<cwd>(\/[^<\n]*)<\/cwd>/.exec(t);
  if (m) return m[1].trim();
  m = /^[ \t]*(?:[-*>]\s+)?(?:Primary working directory|Working directory|Current working directory)\s*:\s*(\/[^\n]+?)\s*$/m.exec(t);
  return m ? m[1] : "";
}

/**
 * CLI-injected user prompts: wire messages with role "user" that the
 * harness generated, not the human. They must never read as (or count as)
 * a human turn. Precise prefixes only — known shapes:
 *   "recap"        — the away-recap prompt, answered then dropped from
 *                    history; a side exchange INSIDE the current turn
 *   "tool-load"    — "Tool loaded." after a deferred-tool fetch; the agent
 *                    just continues its current work
 *   "notification" — "[SYSTEM NOTIFICATION - NOT USER INPUT]" automated
 *                    wakeups (task done, scheduled); these START real
 *                    agent work, so they head a turn — a CLI-authored one.
 *                    Also "[Cross-session delivery notice]"
 *   "compaction"   — the instructions Claude Code sends to have a long
 *                    conversation summarized
 *   "suggestion"   — the request for a next prompt to offer
 * Continuation summaries are NOT listed: they open a resumed thread and
 * are tagged separately. Returns the kind or "".
 */
export function harnessPrompt(text: any): string {
  const t = String(text || "");
  if (t.lastIndexOf("The user stepped away and is coming back.", 0) === 0) return "recap";
  if (t.lastIndexOf("Tool loaded", 0) === 0) return "tool-load";
  if (t.lastIndexOf("[SYSTEM NOTIFICATION", 0) === 0) return "notification";
  if (t.lastIndexOf("[Cross-session delivery notice]", 0) === 0) return "notification";
  if (t.lastIndexOf("The task tools haven't been used recently", 0) === 0) return "reminder";
  if (t.lastIndexOf("[SUGGESTION MODE:", 0) === 0) return "suggestion";
  if (/^CRITICAL: Respond with TEXT ONLY\. Do NOT call any tools\./.test(t)) return "compaction";
  return "";
}

/**
 * What the human typed while the agent worked. Claude Code does not send it
 * as a message of its own: it wraps the words in a sentence to the model,
 * inside a <system-reminder> of a role:"system" message or as a bare text
 * beside the tool results. The words are the human's, the wrapper is not.
 * "" when there are none. ccx reads the same messages from the transcript.
 */
export function midRunWords(text: any): string {
  const t = String(text || "");
  if (t.indexOf("The user sent a new message while you were working:") === -1) return "";
  const re = /(?:^|<system-reminder>)\s*The user sent a new message while you were working:\s*([\s\S]*?)\s*(?=\n\nThis is how Claude Code surfaces messages|\n\nIMPORTANT: After completing your current task|<\/system-reminder>|$)/g;
  const said: string[] = [];
  for (let m = re.exec(t); m; m = re.exec(t)) if (m[1] && !harnessPrompt(m[1])) said.push(m[1]);
  return said.join("\n\n");
}

/** midRunWords over a turn's blocks. */
export function midRunSaid(blocks: any[]): string {
  const said: string[] = [];
  for (const b of blocks || []) {
    const words = b && b.type === "text" ? midRunWords(b.text) : "";
    if (words) said.push(words);
  }
  return said.join("\n\n");
}

/**
 * The /compact (or session-resume) continuation summary: a user-ROLE
 * message whose text is the harness's replacement for the whole history
 * above. One detector shared by the convo tag and the outline's recap
 * head so the two panes can never disagree. Position-at-rewrite-boundary
 * detection stays the callers' primary signal; this is the string
 * fallback for packings where the boundary wasn't computable.
 */
export function continuationSummaryTurn(blocks: any[]): boolean {
  return turnSnippet(blocks).lastIndexOf("This session is being continued from a previous conversation", 0) === 0;
}

/**
 * harnessPrompt over a turn's BLOCKS, catching one extra shape the snippet
 * can't: a user message whose entire text is <system-reminder> blocks (the
 * harness nudges — task-tool reminders, memory recalls). turnSnippet
 * strips reminders, so such a turn snippets to "" — if it still has text
 * blocks and every one carries a reminder, it's kind "reminder".
 */
export function harnessTurnKind(blocks: any[]): string {
  const kind = harnessPrompt(turnSnippet(blocks));
  if (kind) return kind;
  if (turnSnippet(blocks)) return "";
  const txts = (blocks || []).filter((b) => b && b.type === "text" && typeof b.text === "string");
  if (txts.length && txts.every((b) => b.text.indexOf("<system-reminder>") !== -1)) return "reminder";
  // Text with no words of the human's in it at all: a skill's body posted
  // behind its tool result, a client's clock and tool lines between steps.
  if (txts.some((b) => b.text.lastIndexOf("Base directory for this skill", 0) === 0)) return "skill";
  if (txts.some((b) => /^\s*(# AGENTS\.md instructions|<[a-z_ ]+>)/.test(b.text))) return "context";
  return "";
}

/**
 * The recurring harness NOTES — the nudges Claude Code stacks onto a step,
 * either as a role:"system" wire message or as a <system-reminder> block
 * inside a user turn. Five of them repeat after almost every tool call
 * ("Only you see that command's output...", the idle nudge, the token
 * budget, the output style, the date); everything else is a one-off
 * INJECTION whose size and first line say more than a label would.
 *
 * Precise prefixes only — harnessPrompt's discipline. A note we do not know
 * classifies as "note" and the caller still prints its first meaningful
 * line, so a reworded or brand-new nudge degrades to an honest preview
 * instead of a wrong name. Curly apostrophes normalize first (the harness
 * has shipped both).
 */
export function harnessNoteKind(text: any): string {
  const t = String(text || "").replace(/[‘’]/g, "'").trim();
  if (!t) return "";
  if (t.lastIndexOf("Only you see that command", 0) === 0) return "terminal caveat";
  if (t.lastIndexOf("The user hasn't heard from you in a while", 0) === 0) return "idle nudge";
  if (t.lastIndexOf("<total_tokens>", 0) === 0) return "tokens left";
  if (t.lastIndexOf("Proactive output style is active", 0) === 0) return "output style";
  if (t.lastIndexOf("The user sent a new message while you were working", 0) === 0 || t.lastIndexOf("This is how Claude Code surfaces messages", 0) === 0) return "mid-run message";
  if (t.lastIndexOf("Today's date is", 0) === 0 || t.lastIndexOf("<current_time_reminder>", 0) === 0) return "date";
  if (t.lastIndexOf("[SYSTEM NOTIFICATION", 0) === 0) return "notification";
  if (t.lastIndexOf("Note: ", 0) === 0 && t.indexOf("changed on disk since you last read it") !== -1) return "file changed";
  // A hook's output names itself: "SessionStart hook additional context: ..."
  const hook = /^([A-Za-z]+) hook additional context\s*:/.exec(t);
  if (hook) return hook[1] + " hook";
  if (t.lastIndexOf("Codebase and user instructions are shown below", 0) === 0 || t.lastIndexOf("# AGENTS.md instructions", 0) === 0) return "project instructions";
  if (t.lastIndexOf("As you answer the user's questions", 0) === 0) return "session context";
  if (t.lastIndexOf("Contents of ", 0) === 0) return "file contents";
  if (t.lastIndexOf("The following deferred tools", 0) === 0) return "deferred tools";
  if (t.lastIndexOf("The following skills are available", 0) === 0) return "skills";
  if (t.lastIndexOf("Available agent types", 0) === 0) return "agent types";
  if (t.lastIndexOf("Attribution for git commits", 0) === 0) return "attribution";
  if (t.lastIndexOf("You are powered by the model named", 0) === 0) return "model note";
  if (t.lastIndexOf("# Environment", 0) === 0 || /^<(environment_context|user_info)>/.test(t)) return "environment";
  return "note";
}

/** First meaningful line of a note, for the injection summaries: reminder
 * wrappers and markdown heading marks stripped, whitespace collapsed. */
export function harnessNoteHead(text: any, cap?: number): string {
  const lines = String(text || "").replace(/<\/?system-reminder>/g, "").split("\n");
  for (const raw of lines) {
    const s = raw.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
    if (!s) continue;
    const n = cap || 90;
    return s.length > n ? s.slice(0, n - 1) + "…" : s;
  }
  return "";
}

/**
 * A harness message read as the facts worth ONE line. Returns
 *   { notes: [{ kind, chars, head }], tokensLeft, chars, injection }
 * Recurring nudges arrive STACKED in one message, separated by a blank
 * line, so they split and count. An INJECTION (a hook's output, a changed
 * file, the CLAUDE.md block) owns its whole message — splitting it on blank
 * lines would shred a document into nonsense — so it stays one note and the
 * caller names it by size and first line.
 */
export function harnessNotes(text: any): any {
  // The five nudges that repeat every step — the ones worth COUNTING rather
  // than naming one at a time. Everything else is an injection.
  const recurring: Record<string, number> = {
    "terminal caveat": 1, "idle nudge": 1, "tokens left": 1, "output style": 1, "date": 1,
    "mid-run message": 1, // the sentence around the human's words, which are shown as theirs
  };
  const t = String(text || "");
  const parts = t.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
  const firstKind = harnessNoteKind(parts[0] || "");
  if (!parts.length) return { notes: [], tokensLeft: null, chars: 0, injection: false };
  if (!recurring[firstKind]) {
    return {
      notes: [{ kind: firstKind, chars: t.length, head: harnessNoteHead(t) }],
      tokensLeft: null,
      chars: t.length,
      injection: true,
    };
  }
  const notes: any[] = [];
  let tokensLeft: number | null = null;
  for (const p of parts) {
    const kind = harnessNoteKind(p);
    if (kind === "tokens left") {
      const m = /<total_tokens>\s*([\d,]+)/.exec(p);
      if (m) tokensLeft = parseInt(m[1]!.replace(/,/g, ""), 10);
    }
    notes.push({ kind, chars: p.length, head: harnessNoteHead(p) });
  }
  return { notes, tokensLeft, chars: t.length, injection: false };
}

/**
 * The one line a folded harness message shows:
 *   recurring  "3 harness notes · terminal caveat · 14.9M tokens left · output style"
 *   injection  "SessionStart hook · 12.3k chars · deadman: auto-handoff from ..."
 * "" when there is nothing to summarize.
 */
export function harnessNoteLine(text: any): string {
  const s = harnessNotes(text);
  if (!s.notes.length) return "";
  if (s.injection) {
    const n = s.notes[0];
    const bits = [n.kind === "note" ? "injected context" : n.kind, fmtCompact(s.chars) + " chars"];
    if (n.head) bits.push(n.head);
    return bits.join(" · ");
  }
  const bits = [s.notes.length + " harness note" + (s.notes.length === 1 ? "" : "s")];
  for (const n of s.notes) {
    if (n.kind === "tokens left") {
      bits.push(s.tokensLeft != null ? fmtCompact(s.tokensLeft) + " tokens left" : "tokens left");
      continue;
    }
    bits.push(n.kind === "note" ? n.head || "note" : n.kind);
  }
  return bits.join(" · ");
}

/**
 * Claude Code's persistent MEMORY: the notes it keeps for itself under
 * `<home>/.claude/projects/<project-key>/memory/` (MEMORY.md is the index).
 * A Read/Write/Edit there is not a file operation like any other — it is the
 * agent remembering, and the conversation says so with its own mark.
 *
 * Returns { op: "read"|"write"|"edit", file } or null. The path shape is the
 * gate, not the word "memory": a repo's own ./memory/notes.md is a plain
 * file. Bash that happens to `cat` the same path is not claimed — the tool
 * the agent chose is the fact we have.
 */
export function memoryOp(name: any, input: any): any {
  const op = name === "Read" || name === "NotebookRead" ? "read"
    : name === "Write" ? "write"
    : name === "Edit" || name === "MultiEdit" || name === "NotebookEdit" ? "edit"
    : "";
  if (!op) return null;
  const i = input || {};
  const p = String(i.file_path || i.notebook_path || i.path || i.file || "");
  if (!/(^|\/)\.claude\/projects\/[^/]+\/memory\/[^/]+$/.test(p)) return null;
  return { op, file: p.slice(p.lastIndexOf("/") + 1) };
}

/**
 * The subagent-dispatch tool names: a tool_use with one of these SPAWNS a
 * thread (buildSession's agent linker keys on the same names; so does the
 * page's fold). Name-level only — whether a given call is a dispatch or
 * task tracking is a SHAPE question (a dispatch carries subagent_type /
 * prompt, a tracked task carries subject, a Workflow carries a script and
 * links by its open window, never by text), which stays with the caller.
 */
export function isSpawnTool(name: any): boolean {
  return name === "Task" || name === "Agent" || name === "TaskCreate" || name === "Workflow";
}

/**
 * Group visible message-turns into working-loop TURNS — the unit a human
 * means by "turn": user request → agent work (thinking, tool calls,
 * subagents, intermediate narration) → final response. A genuine user
 * message heads a new loop; harness-injected user prompts (harnessPrompt)
 * and all assistant messages join the open loop; the loop's last assistant
 * message is its final response. Turns arriving before any user head (a
 * thread cut mid-history) collect into a headless loop. Automated
 * notifications head a turn too — a CLI-authored one (headInjected).
 * Each assistant member is one STEP of the loop — one iteration of the
 * agentic cycle, i.e. one wire request (assistant message + the tool
 * results that answer it). Steps number 1-based within their loop; the
 * final response is the loop's last step.
 * Returns [{head: idx|null, headInjected: kind|"", members: [idx...],
 * final: idx|null, injected: {idx: kind}, said: {idx: words}, steps:
 * {idx: n}, stepCount}] over the input array's indices. "said" is what the
 * human typed while the loop ran: theirs, but not a turn of its own, so an
 * address means the same step here and in ccx.
 */
export function loopTurns(vis: any[]): any[] {
  const loops: any[] = [];
  let cur: any = null;
  for (let i = 0; i < (vis || []).length; i++) {
    const turn = vis[i];
    if (!turn) continue;
    const said = turn.role === "assistant" ? "" : midRunSaid(turn.blocks);
    if (said && cur) {
      cur.said[i] = said;
      cur.members.push(i);
      continue;
    }
    if (turn.role === "user") {
      const kind = harnessTurnKind(turn.blocks);
      if (!kind || kind === "notification") {
        // What the harness sent ahead of the first ask is not a turn of its
        // own: the ask that follows it is turn 1.
        if (cur && cur.head === null && !cur.stepCount) {
          cur.head = i;
          cur.headInjected = kind;
          continue;
        }
        cur = { head: i, headInjected: kind, members: [], final: null, injected: {}, said: {}, steps: {}, stepCount: 0 };
        loops.push(cur);
        continue;
      }
      if (!cur) { cur = { head: null, headInjected: "", members: [], final: null, injected: {}, said: {}, steps: {}, stepCount: 0 }; loops.push(cur); }
      cur.injected[i] = kind;
      cur.members.push(i);
      continue;
    }
    if (!cur) { cur = { head: null, headInjected: "", members: [], final: null, injected: {}, said: {}, steps: {}, stepCount: 0 }; loops.push(cur); }
    cur.members.push(i);
    if (turn.role === "assistant") { cur.final = i; cur.steps[i] = ++cur.stepCount; }
    // A role that is neither user nor assistant (Claude Code sends its
    // nudges as role "system" messages) is harness-authored by
    // definition: an injected member, never a head, never the human.
    else cur.injected[i] = harnessPrompt(turnSnippet(turn.blocks)) || String(turn.role || "system");
  }
  return loops;
}

/**
 * ccx-style one-line preview for a tool_use, keyed by tool name. ws (the
 * workspace root) relativizes file paths — the fold says src/ui.ts, not the
 * full container path. Covers the full Claude Code tool surface (file tools,
 * shell, search, web, plan/task/agent procedures, MCP resources); unknown
 * tools return "" so callers fall back to a raw input snippet.
 */
export function toolPreview(name: string, input: any, ws?: any): string {
  const i = input || {};
  switch (name) {
    // Bash carries the model's own one-line intent in `description` —
    // lead with it (the "what"), keep the literal command after (the
    // ground truth; the fold body holds it in full). Paths inside the
    // command relativize for display (wsRelText).
    case "Bash": return (typeof i.description === "string" && i.description ? i.description + " · " : "") + "$ " + wsRelText(i.command || "", ws);
    case "BashOutput": case "TaskOutput": return "shell " + (i.bash_id || i.task_id || i.shell_id || "?") + (i.filter ? " · /" + i.filter + "/" : "");
    case "KillShell": case "KillBash": case "TaskStop": return "shell " + (i.shell_id || i.bash_id || i.task_id || "?");
    case "Read": case "NotebookRead": {
      // file_path is Claude Code's key; kimi's Read sends `path`.
      let r = wsPath(i.file_path || i.notebook_path || i.path || i.file, ws);
      if (typeof i.limit === "number" && typeof i.offset === "number") r += " · " + i.limit + " lines from " + i.offset;
      else if (typeof i.limit === "number") r += " · first " + i.limit + " lines";
      else if (typeof i.offset === "number") r += " · from line " + i.offset;
      return r;
    }
    case "Write": {
      const len = typeof i.content === "string" ? i.content.length : 0;
      return wsPath(i.file_path || i.path, ws) + (len ? " · " + fmtCompact(len) + " chars" : "");
    }
    case "Edit": {
      let r = wsPath(i.file_path || i.path, ws);
      if (i.replace_all) r += " · replace all";
      return r;
    }
    case "MultiEdit": {
      const n = Array.isArray(i.edits) ? i.edits.length : 0;
      return wsPath(i.file_path, ws) + (n ? " · " + n + " edits" : "");
    }
    case "NotebookEdit": return wsPath(i.notebook_path || i.file_path, ws);
    case "LS": return wsPath(i.path, ws);
    case "Grep": return "/" + (i.pattern || "") + "/" + (i.path ? " in " + wsPath(i.path, ws) : "") + (i.glob ? " · " + i.glob : "");
    case "Glob": return (i.pattern || "") + (i.path ? " in " + wsPath(i.path, ws) : "");
    case "Task": case "Agent": case "TaskCreate": {
      // Two wire shapes share these names: the subagent dispatch
      // (subagent_type/description/prompt) and task-tracking TaskCreate
      // (subject/description). A dispatch names who was spawned for what;
      // a tracked task previews as its subject line.
      if (i.subagent_type || typeof i.prompt === "string") return "[" + (i.subagent_type || "agent") + "] " + (i.description || "");
      return i.subject || i.description || "";
    }
    case "TaskUpdate": return "#" + (i.taskId || "?") + (i.status ? " → " + i.status : "");
    case "TaskGet": return "#" + (i.taskId || "?");
    case "TaskList": return "";
    case "TodoRead": return "";
    case "SendMessage": return (i.recipient || i.agent || i.agentName || "") + (typeof i.message === "string" ? (i.recipient || i.agent || i.agentName ? " · " : "") + i.message.slice(0, 80) : "");
    case "WebFetch": return i.url || "";
    case "WebSearch": case "ToolSearch": return i.query || "";
    case "Skill": return (i.skill || i.command || "") + (typeof i.args === "string" && i.args ? " " + i.args : "");
    case "SlashCommand": return i.command || "";
    case "AskUserQuestion": {
      const qs = Array.isArray(i.questions) ? i.questions : [];
      const first = (qs[0] && qs[0].question) || "";
      return first + (qs.length > 1 ? " · +" + (qs.length - 1) + " more" : "");
    }
    case "EnterPlanMode": return "";
    case "ExitPlanMode": {
      // The plan itself is markdown; its first non-heading-marker line is
      // the human preview, the fold body keeps the whole plan.
      const first = String(i.plan || "").split("\n").find((l: string) => l.trim()) || "";
      return first.replace(/^#+\s*/, "").slice(0, 120);
    }
    case "EnterWorktree": case "ExitWorktree": return i.name || "";
    case "Workflow": {
      if (typeof i.name === "string" && i.name) return i.name;
      // Inline scripts carry their identity in meta.name — pull it out so
      // the row says which workflow ran, not "Workflow(...)".
      const m = /name\s*:\s*['"]([^'"]+)['"]/.exec(String(i.script || "").slice(0, 600));
      if (m) return m[1] || "";
      return i.scriptPath ? wsPath(i.scriptPath, ws) : "";
    }
    case "ListMcpResources": return i.server || "";
    case "ReadMcpResource": return (i.server ? i.server + " · " : "") + (i.uri || "");
    case "TodoWrite": {
      if (!Array.isArray(i.todos)) return "";
      const done = i.todos.filter((t: any) => t && t.status === "completed").length;
      return i.todos.length + " todos" + (done ? " · " + done + " done" : "");
    }
    default: {
      // Foreign tool surfaces (kimi/codex/grok CLIs, MCP tools) — rather
      // than enumerate every client, preview the most informative string
      // argument; the raw JSON stays one fold away. Path-ish keys
      // relativize like the named cases above.
      const pathKeys = ["path", "file_path", "file", "filename"];
      for (const k of pathKeys) {
        if (typeof i[k] === "string" && i[k]) return wsPath(i[k], ws);
      }
      const infoKeys = ["pattern", "query", "command", "cmd", "url", "name", "subject", "description", "message", "prompt", "text", "input"];
      for (const k of infoKeys) {
        const v = i[k];
        if (typeof v === "string" && v) return wsRelText(v, ws).slice(0, 100);
        // codex shell sends command as an argv array
        if (Array.isArray(v) && v.length && v.every((x: any) => typeof x === "string")) {
          return wsRelText(v.join(" "), ws).slice(0, 100);
        }
      }
      return "";
    }
  }
}

/**
 * Minimal HTML escaper for the rich tool bodies below — session.ts owns it
 * (page inlining: cross-calls resolve by NAME, so the helper must be inlined
 * beside its callers; the page's own escapeHtml stays untouched).
 */
export function escHtml(s: any): string {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** One Edit hunk as a git-style diff: the removed block, then the added. */
export function diffHunk(oldS: any, newS: any): string {
  const del = String(oldS || "").split("\n").map((l) => '<span class="dv-del">- ' + escHtml(l) + "</span>").join("");
  const add = String(newS || "").split("\n").map((l) => '<span class="dv-add">+ ' + escHtml(l) + "</span>").join("");
  return '<pre class="diffview">' + del + add + "</pre>";
}

/**
 * Rich fold bodies for tools whose input has a better shape than raw JSON —
 * the session view shows the CHANGE (a diff, a checklist), with the raw
 * input one fold deeper. Returns "" for tools without a rich form so the
 * caller falls back to pretty JSON. HTML-safe by construction (escHtml on
 * every wire string).
 */
export function richToolBody(name: string, input: any): string {
  const i = input || {};
  if (name === "Edit" && typeof i.old_string === "string" && typeof i.new_string === "string") {
    return diffHunk(i.old_string, i.new_string) + (i.replace_all ? '<div class="dv-note">replace all occurrences</div>' : "");
  }
  if (name === "MultiEdit" && Array.isArray(i.edits) && i.edits.length) {
    let h = "";
    for (const e of i.edits) if (e) h += diffHunk(e.old_string, e.new_string);
    return h;
  }
  if (name === "Write" && typeof i.content === "string") {
    return '<pre class="diffview">' +
      i.content.split("\n").map((l: string) => '<span class="dv-add">+ ' + escHtml(l) + "</span>").join("") +
      "</pre>";
  }
  if (name === "TodoWrite" && Array.isArray(i.todos) && i.todos.length) {
    let h = '<div class="todolist">';
    for (const t of i.todos) {
      if (!t) continue;
      const st = t.status === "completed" ? "☑" : t.status === "in_progress" ? "▸" : "☐";
      h += '<div class="todo-row todo-' + escHtml(t.status || "pending") + '"><span class="todo-st">' + st + "</span>" +
        escHtml(t.content || t.subject || "") + "</div>";
    }
    return h + "</div>";
  }
  if (name === "AskUserQuestion" && Array.isArray(i.questions) && i.questions.length) {
    let h = '<div class="todolist">';
    for (const q of i.questions) {
      if (!q) continue;
      h += '<div class="todo-row"><span class="todo-st">?</span>' + escHtml(q.question || "") + "</div>";
      for (const o of Array.isArray(q.options) ? q.options : [])
        h += '<div class="todo-row todo-opt"><span class="todo-st">·</span>' + escHtml((o && o.label) || "") + "</div>";
    }
    return h + "</div>";
  }
  if (name === "Workflow" && typeof i.script === "string") {
    // The script's meta block names the workflow's phases — surface the
    // orchestration shape without dumping the whole script.
    const m = /phases\s*:\s*\[([\s\S]{0,800}?)\]/.exec(i.script.slice(0, 2000));
    if (m) {
      const phases: string[] = [];
      const re = /title\s*:\s*['"]([^'"]+)['"]/g;
      let x;
      while ((x = re.exec(m[1]!))) phases.push(x[1]!);
      if (phases.length) return '<div class="dv-note">phases: ' + escHtml(phases.join(" → ")) + "</div>";
    }
  }
  return "";
}

/**
 * Where a thread's wall-clock went, read off the wire alone — dsh's
 * Trajectory lanes (Input / Model / Tools) in cctrace's terms. For every
 * reply attributed to a request, `model` is that request's duration, and
 * the gap from its response end to the NEXT attributed request's start is:
 *   tools    — same working loop and the reply made tool calls (the harness
 *              ran them; one gap may cover several calls run in parallel, so
 *              it is the STEP's tool time, never per call);
 *   waiting  — same loop, no tool call in the reply (the harness came back
 *              on its own: a nudge, a loaded tool, a recap);
 *   between  — the loop ended there (the next prompt took that long to
 *              arrive — a human typing, a harness resuming; the label
 *              names the gap, not its cause).
 * Failed, superseded and unattributed requests are not on the reply path
 * and add nothing; the gap simply spans them. All ms. The path is the
 * spine's attributed replies in order; `pairOf(id)` resolves each to its
 * wire pair (the page keeps that index; a finished thread carries ids).
 *   { wall, model, tools, waiting, between, steps,
 *     byPair: { [pairId]: { tools | waiting, t0, t1 } } }
 * byPair carries the gap's ABSOLUTE window beside its ms so the trajectory
 * lanes draw exactly the gap this arithmetic counts — tools/waiting time has
 * one definition, not two (docs/design/replay-stage.md).
 */
export function threadTimeSplit(t: any, pairOf: (id: string) => any): any {
  const out: any = { wall: 0, model: 0, tools: 0, waiting: 0, between: 0, steps: 0, byPair: {} };
  const vis = (t && t.turns ? t.turns : []).filter((x: any) => x && !x.toolResultsOnly);
  const loops = loopTurns(vis);
  const path: any[] = []; // { p, loop, calls } in spine order
  for (let li = 0; li < loops.length; li++) {
    for (const v of loops[li].members) {
      const turn = vis[v];
      if (!turn || turn.role !== "assistant" || !turn.pairId) continue;
      const p = pairOf(turn.pairId);
      if (!p || !p.request) continue;
      path.push({ p, loop: li, calls: (turn.blocks || []).some((b: any) => b && (b.type === "tool_use" || b.type === "server_tool_use")) });
    }
  }
  if (!path.length) return out;
  for (let i = 0; i < path.length; i++) {
    const { p, loop, calls } = path[i];
    const dur = p.duration || 0;
    out.model += dur;
    out.steps++;
    const next = path[i + 1];
    if (!next) continue;
    const gap = Math.max(0, ((next.p.request.timestamp || 0) - (p.request.timestamp || 0)) * 1000 - dur);
    if (loop !== next.loop) { out.between += gap; continue; }
    const kind = calls ? "tools" : "waiting";
    out[kind] += gap;
    // t0 = this reply's end, t1 = t0 + the gap (never the next request's raw
    // start: a clock that went backwards clamps to a zero-width window, so
    // t1 - t0 is always exactly the ms counted above).
    const end = (p.request.timestamp || 0) * 1000 + dur;
    const slot: any = { t0: end, t1: end + gap };
    slot[kind] = gap;
    out.byPair[p.id] = slot;
  }
  const first = path[0].p;
  const last = path[path.length - 1].p;
  out.wall = Math.max(0, ((last.request.timestamp || 0) - (first.request.timestamp || 0)) * 1000 + (last.duration || 0));
  return out;
}
