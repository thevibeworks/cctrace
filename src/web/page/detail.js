// ---- Detail panel ----

// The request behind a step: what it was, what it cost, its headers and
// bodies, then the conversation it carried. The same panel in every view.

function detailNavHtml(id) {
  const ids = evidenceList();
  const i = ids.indexOf(id);
  const place = places().at[id] || {};
  return '<div class="detail-top">' +
    '<span class="d-addr mono">' + (addrStr(place.ord, place.step) || 'request') + '</span>' +
    '<span class="d-pos">' + (i === -1 ? '' : (i + 1) + ' of ' + ids.length) + '</span>' +
    '<button class="icon-btn" onclick="navDetail(-1)"' + (i <= 0 ? ' disabled' : '') + ' aria-label="Previous request" title="Previous (k)">' + UI_ICONS.arrowUp + '</button>' +
    '<button class="icon-btn" onclick="navDetail(1)"' + (i === -1 || i >= ids.length - 1 ? ' disabled' : '') + ' aria-label="Next request" title="Next (j)">' + UI_ICONS.arrowDown + '</button>' +
    '<button class="btn d-id mono" data-id="' + escapeHtml(id) + '" onclick="copyReqId(event, this)" title="Request id\n' + escapeHtml(id) + '\n---\n> click copies it">' + escapeHtml(id.slice(0, 8)) + '</button>' +
    '<button class="icon-btn" onclick="closeEvidence()" aria-label="Close" title="Close (Esc)">' + UI_ICONS.x + '</button>' +
  '</div>';
}

function refreshDetailNav() {
  if (!detailId) return;
  const nav = detailEl.querySelector('.detail-top');
  if (nav) nav.outerHTML = detailNavHtml(detailId);
}

function renderDetail(id) {
  const pair = detailOriginal && detailOriginal.id === id ? detailOriginal : pairs.find(p => p.id === id);
  if (!pair) {
    return detailNavHtml(id) + '<div class="empty">Request "' + escapeHtml(id) + '" is not on this page' +
      (pairs.length === 0 ? ' (nothing loaded yet)' : '') + '. <a href="#/requests">Back to the list</a></div>';
  }
  const { request, response, duration } = pair;
  const cat = CAT_BY_ID[pair._cat] || CAT_BY_ID.other;
  const status = response ? response.status : 0;
  const subject = pair._cat === 'messages' ? callSubject(pair) : '';
  const place = places().at[id];
  // Where it sits in the other views: the same selection, one click away.
  const inSession = place && place.thread && view !== 'session'
    ? '<a href="' + threadHash(place.thread.key) + (place.ord != null ? '/~' + addrStr(place.ord, place.step) : '') + '">Read in Session</a>' : '';
  const inContext = place && view !== 'context' && wireDialect(pair)
    ? '<a href="' + ctxHash(place.thread.key, ctxMode) + '">Open its context</a>' : '';
  let html = detailNavHtml(id) + '<div class="detail-body"><div class="detail-req">' +
      (subject ? '<h2>' + subject + '</h2>' : '') +
      '<div class="d-line mono"><span class="' + (status >= 200 && status < 400 ? 'ok' : 'err') + '">' + (status || 'no response') + '</span> ' +
        escapeHtml(request.method) + ' ' + escapeHtml(request.url) + '</div>' +
      '<div class="d-line"><i class="cat-dot" style="--cat:' + cat.color + '"></i>' + escapeHtml(cat.id === 'messages' ? 'Model call' : cat.label) +
        ' \u00b7 ' + fmtDateTime(new Date(request.timestamp * 1000)) + (response ? ' \u00b7 ' + escapeHtml(fmtSpan(duration || 0)) : '') +
        (pair.prior ? ' \u00b7 from an earlier run, <span class="mono">' + escapeHtml(pair.prior) + '</span>' : '') + '</div>' +
      (inSession || inContext ? '<div class="d-line d-links">' + inSession + inContext + '</div>' : '') +
    '</div>';
  // Facts, then headers and bodies (short or folded), then the conversation:
  // it is the megabyte tail, so nothing sits behind it.
  if (pair._cat === 'messages') html += messagesChips(pair);
  else if (pair._cat === 'tokens') html += tokensChips(pair);
  else if (pair._cat === 'usage') html += renderUsagePanel(pair);
  if (response && response.perf) html += timingSection(response.perf, originReportedMs(response.headers));
  html += headersSection(pair);
  html += rawSections(pair);
  if (pair._cat === 'messages' || pair._cat === 'tokens') html += renderConversation(pair);
  return html + '</div>';
}

// The chunk slider in the Timing section (src/perf-view.ts): it moves the
// line over both plots and rewrites the reading under them.
window.inspectChunk = function(input) {
  const plot = input.closest('.perf-plot');
  if (!plot._samples) plot._samples = plot.dataset.samples.split(',').map(Number);
  const i = Number(input.value);
  plot.style.setProperty('--at', (i + 0.5) * 400 / plot._samples.length + '%');
  plot.querySelector('output').textContent = chunkLabel(plot._samples, i);
};

// Values are escaped here, not by callers: fmtCost can emit "<$0.0001"
// and wire-derived strings can hold anything — a chip must never be able
// to open a tag.
function kv(label, value, cls, title) {
  return '<span class="kv"' + (title ? ' title="' + escapeHtml(label + '\n' + title) + '"' : '') + '><b>' + label + '</b><span' + (cls ? ' class="' + cls + '"' : '') + '>' + escapeHtml(value) + '</span></span>';
}

function isNewestModelPair(pair) {
  if (pair._cat !== 'messages') return false;
  for (const p of pairs) {
    if (p._cat === 'messages' && p !== pair && pairEndMs(p) > pairEndMs(pair)) return false;
  }
  return true;
}

function messagesChips(pair) {
  const m = extractCallInfo(pair);
  let row1 = '';
  if (m.error) row1 += kv('error', m.error, 'err');
  if (m.model) row1 += kv('model', m.model, 'model');
  const eff = extractEffort(pair.request.body);
  if (eff) row1 += kv('effort', eff.v, '', eff.title);
  // A folded request body no longer says it asked for a stream; the reply does.
  row1 += kv('stream', m.stream || /event-stream/i.test((pair.response && pair.response.headers && pair.response.headers['content-type']) || '') ? 'yes' : 'no');
  if (m.maxTokens != null) row1 += kv('max_tokens', m.maxTokens.toLocaleString());
  if (m.temperature != null) row1 += kv('temp', m.temperature);
  if (m.stopReason) row1 += kv('stop', m.stopReason, m.stopReason === 'end_turn' || m.stopReason === 'tool_use' ? '' : 'warn');
  if (pair.response && pair.response.truncated) row1 += kv('stopped', 'early', 'warn', 'stream ended before completion \u2014 the partial response up to that point was captured (cctrace keeps capturing after a CLI abort)');
  if (m.serviceTier) row1 += kv('tier', m.serviceTier);
  if (m.error) return '<div class="kvs">' + row1 + '</div>';
  let row2 = '';
  row2 += kv('input', m.input.toLocaleString());
  row2 += kv('output', m.output.toLocaleString());
  if (m.thinking > 0) row2 += kv('thinking', m.thinking.toLocaleString());
  const cache = summarizeCache(m, pair.request.body,
    pair.response && typeof pair.response.timestamp === 'number' ? pair.response.timestamp * 1000 : null);
  if (cache) {
    // "expired" only on the NEWEST model call: older deadlines are
    // meaningless (any later hit refreshed the TTL) — same rule as
    // the requests list.
    const expired = cache.expiresAt && isNewestModelPair(pair) && Date.now() > cache.expiresAt;
    row2 += kv('cache', cache.v + (expired ? ' · expired' : ''), expired ? 'warn' : cache.c,
      cache.title + (expired ? ' — EXPIRED at render time: resuming this session now re-writes the prefix at write price' : ''));
  }
  // Derived metrics: effective prompt size, streaming speed, estimated cost.
  const prompt = m.input + m.cacheRead + m.cacheWrite;
  if (prompt > 0) row2 += kv('prompt', fmtCompact(prompt), '', prompt.toLocaleString() + ' prompt tokens = input + cache read + cache write');
  const lat = extractLatency(pair);
  if (lat) {
    row2 += kv(lat.isToken ? 'first token' : 'first byte', fmtMs(lat.ms), '',
      (lat.isToken ? 'time from request start to the first streamed token event'
        : 'time from request start to the first response body byte (no token event seen)') +
      (lat.pct != null ? ' \u2014 ' + lat.pct + '% of ' + fmtMs(lat.totalMs) + ' wall-clock' : ''));
  }
  if (m.output > 0 && pair.duration > 400) {
    const streamed = lat && lat.isToken && pair.duration > lat.ttftMs;
    const tps = streamed ? streamRate(pair, m) : m.output / (pair.duration / 1000);
    if (tps != null) row2 += kv('speed', (tps >= 10 ? Math.round(tps) : tps.toFixed(1)) + ' tok/s', '', streamed
      ? 'output tokens / streaming time after the first token (' + fmtMs(pair.duration - lat.ttftMs) + ')'
      : 'output tokens / wall-clock duration (includes time-to-first-token)');
  }
  const cost = pairCost(m);
  if (cost && cost.total > 0) row2 += kv('cost', fmtCost(cost.total), '', costTitle(cost));
  return '<div class="kvs">' + row1 + row2 + '</div>';
}

function tokensChips(pair) {
  const t = extractTokenCount(pair);
  const req = pair.request.body || {};
  let out = '';
  if (t.model) out += kv('model', t.model, 'model');
  if (t.tokens != null) out += kv('input tokens', t.tokens.toLocaleString(), 'ok');
  if (Array.isArray(req.messages)) out += kv('messages', req.messages.length);
  if (Array.isArray(req.tools) && req.tools.length) out += kv('tools', req.tools.length);
  return '<div class="kvs">' + out + '</div>';
}

// One fold, everywhere: a line that says what is inside, then the inside.
// extraHtml sits at the right edge and is raw: only renderer-built markup
// goes there, never wire-derived strings.
function fold(title, hint, body, cls, open, extraHtml, icon) {
  // A conversation fold is peekable: dwelling on the closed line shows the
  // first lines of its result, so it carries no tooltip of its own.
  const peek = /fold-(tool|agent|skill|mcp|mem|sys|work)/.test(String(cls || '')) ? ' data-peek' : '';
  const hintTip = !peek && hint && hint.length > 60
    ? ' data-tip="' + escapeHtml(String(title) + '\n' + String(hint).slice(0, 600) + (hint.length > 600 ? '\u2026' : '')) + '"'
    : '';
  return '<details class="fold ' + (cls || '') + '"' + (open ? ' open' : '') + '>' +
    '<summary' + peek + hintTip + '>' + (icon ? '<span class="fold-ico">' + icon + '</span>' : '') +
    '<span class="fold-title">' + escapeHtml(title) + '</span>' +
    '<span class="fold-hint">' + (hint ? escapeHtml(hint) : '') + '</span>' +
    '<button class="fold-btn fold-copy" onclick="copyFoldBody(event, this)">copy</button>' +
    (extraHtml || '') +
    '</summary><div class="fold-body">' + body + '</div></details>';
}

function snippet(v, n) {
  let s = typeof v === 'string' ? v : (JSON.stringify(v) || '');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '...' : s;
}

// Full GFM markdown via marked.js — tables, lists, task lists, code
// blocks, blockquotes, strikethrough, and everything the old regex
// renderer missed. Raw HTML in model output is escaped (same security
// posture as before). Links open in a new tab.
marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) { return escapeHtml(text); },
    link({ href, title, tokens }) {
      const t = this.parser.parseInline(tokens);
      return '<a href="' + href + '" target="_blank" rel="noopener"' +
        (title ? ' title="' + title + '"' : '') + '>' + t + '</a>';
    },
    code({ text, lang }) {
      const cls = lang ? ' class="language-' + escapeHtml(lang) + '"' : '';
      return '<pre class="md-code"><code' + cls + '>' + text + '</code></pre>';
    },
  },
});
function renderMd(text) {
  let t = String(text == null ? '' : text);
  t = t.replace(/\u001b\[[0-9;:?]*[a-zA-Z]/g, '')
       .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  return marked.parse(t);
}

// A long text READS IN PLACE (item 11): the block keeps a bounded height
// and scrolls inside itself, with its size stated in a thin header and
// one "expand" in the corner that lifts the bound. The old pattern —
// clamp to 380px, then a "show all · N chars" click — made every long
// tool result a two-step read, and a clamped block hid how much was
// left behind a gradient. Scroll CHAINING stays default: the page keeps
// scrolling once the inner box reaches its end, which is the wheel-trap
// the clamp was invented to avoid.
// md renders assistant reply text as markdown (marked.js GFM).
function textBlock(text, cls, md, copy) {
  const t = String(text == null ? '' : text);
  const mcls = 'msg-text' + (md ? ' msg-md' : '') + (cls ? ' ' + cls : '');
  const inner = '<div class="' + mcls + '">' + (md ? renderMd(t) : escapeHtml(t)) + '</div>';
  // copy: a hover copy button for standalone user/assistant text (thinking
  // and tool_result text live inside folds that already carry copy). The
  // button copies the block's full text, bounded or expanded.
  const box = copy && t
    ? '<div class="pre-wrap"><button class="copy-btn" onclick="copyBlock(this)" title="Copy">' + COPY_SVG + '</button>' + inner + '</div>'
    : inner;
  // The agent's own words are never boxed: a final answer reads in full.
  if (md || t.length <= 2000) return box;
  const lines = t.split('\n').length;
  return '<div class="msg-box">' +
    '<div class="msg-box-h"><span class="msg-box-n">' + fmtCompact(t.length) + ' chars \u00b7 ' +
      fmtCompact(lines) + ' line' + (lines === 1 ? '' : 's') + '</span>' +
    '<button class="msg-box-x" onclick="toggleBox(this)"' +
      '>expand</button></div>' +
    '<div class="msg-box-s">' + box + '</div></div>';
}
window.toggleBox = function(btn) {
  const box = btn.closest ? btn.closest('.msg-box') : btn.parentElement.parentElement;
  if (!box) return;
  const open = box.classList.toggle('open');
  btn.textContent = open ? 'collapse' : 'expand';
  if (!open && box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
};

// ---- Harness notes fold to one line (item 10) ----
// Claude Code stacks the same nudges onto almost every step — as
// <system-reminder> blocks appended to a tool result or a user turn,
// and as bare role:"system" wire messages. Rendered in full they ARE
// the conversation on a working session. So: the notes collapse to one
// summarized line with a chevron, and the human's own text in the same
// block renders exactly as before — a prompt is never folded.
function harnessSplit(text) {
  const t = String(text == null ? '' : text);
  if (t.indexOf('<system-reminder>') === -1) return null;
  const notes = [];
  const human = t.replace(/<system-reminder>([\s\S]*?)<\/system-reminder>/g, function(_, inner) {
    notes.push(String(inner).trim());
    return '';
  }).trim();
  if (!notes.length) return null;
  return { notes: notes.join('\n\n'), human: human };
}
// The folded line itself: SYSTEM + what the notes say. The body holds
// every byte, one click away (and inside item 11's scroll box).
function sysFold(text) {
  const line = harnessNoteLine(text) || fmtCompact(String(text || '').length) + ' chars';
  return fold('Harness', line, textBlock(text, 'sys-note'), 'fold-sys');
}
function textOrHarness(text, md, copy) {
  const hs = harnessSplit(text);
  if (!hs) return textBlock(text, '', md, copy);
  return (hs.human ? textBlock(hs.human, '', md, copy) : '') + sysFold(hs.notes);
}

function renderBlock(b, md) {
  if (b == null) return '';
  if (typeof b === 'string') return textOrHarness(b, md, true);
  const type = b.type;
  if (type === 'text') return textOrHarness(b.text, md, true);
  if (type === 'thinking') {
    const t = b.thinking || '';
    if (!t) return '';
    return fold('Thinking', snippet(t, 120), textBlock(t, 'think'), 'fold-think');
  }
  if (type === 'redacted_thinking') return '<div class="block-note">redacted thinking</div>';
  if (type === 'tool_use' || type === 'server_tool_use') {
    const pv = toolPreview(b.name || '?', b.input, wsRoot()) || snippet(b.input, 110);
    return fold(b.name || '?', pv, preBlock(formatJson(b.input)), 'fold-tool');
  }
  if (type === 'tool_result') {
    let body = '';
    if (typeof b.content === 'string') body = textOrHarness(b.content, false, false);
    else if (Array.isArray(b.content)) body = renderBlockRun(b.content, (c) => renderBlock(c));
    else body = preBlock(formatJson(b.content));
    const len = typeof b.content === 'string' ? fmtCompact(b.content.length) + ' chars \u00b7 ' : '';
    return fold('tool_result' + (b.is_error ? ' \u00b7 error' : ''), len + snippet(b.content, 90), body, b.is_error ? 'errline' : '');
  }
  if (type === 'image') return renderGallery([b]);
  return fold(String(type || 'block'), '', preBlock(formatJson(b)));
}

// ---- Images are SHOWN (item 15) ----
// A screenshot the agent looked at is evidence; hiding it behind a
// click-to-toggle made the reader guess. Blocks render in order, and a
// RUN of images collapses into one gallery so a Read of five
// screenshots is a grid, not five stacked columns.
function renderBlockRun(list, one) {
  const arr = list || [];
  let out = '';
  let i = 0;
  while (i < arr.length) {
    if (arr[i] && arr[i].type === 'image') {
      const imgs = [];
      while (i < arr.length && arr[i] && arr[i].type === 'image') imgs.push(arr[i++]);
      out += renderGallery(imgs);
      continue;
    }
    out += one(arr[i]);
    i++;
  }
  return out;
}
// content-visibility on the wrapper is not decoration: a hundred
// decoded screenshots cost gigabytes of bitmap, so an offscreen gallery
// is never rasterized, and every <img> is lazy besides.
function renderGallery(imgs) {
  let cells = '';
  let n = 0;
  for (const b of imgs) {
    const one = renderImageBlock(b);
    if (one.indexOf('msg-img') !== -1) n++;
    cells += one;
  }
  return '<div class="msg-imgwrap' + (n > 1 ? ' gal' : '') + '">' + cells + '</div>';
}

// Image blocks render as REAL images when the bytes are already in the
// trace (Anthropic base64 source, or a data: URL an OpenAI-dialect
// image_url carried) — shown at reading size, click opens the lightbox.
// Wire-controlled fields are validated, not trusted: media_type against
// an image/* shape, the base64 payload against its alphabet. A REMOTE
// url stays a note with the address — the viewer must never auto-fetch a
// wire-named resource (a captured conversation could point the reader's
// browser anywhere).
function renderImageBlock(b) {
  const src = b.source || {};
  const mt = typeof src.media_type === 'string' && /^image\/[\w.+-]+$/.test(src.media_type) ? src.media_type : '';
  let dataUrl = '';
  if (src.type === 'base64' && typeof src.data === 'string' && mt &&
      /^[A-Za-z0-9+/=\s]+$/.test(src.data.slice(0, 4096))) {
    dataUrl = 'data:' + mt + ';base64,' + src.data.replace(/[^A-Za-z0-9+/=]/g, '');
  } else if (typeof src.dataUrl === 'string' && /^data:image\/[\w.+-]+[;,]/.test(src.dataUrl)) {
    dataUrl = src.dataUrl;
  }
  if (dataUrl) {
    const kb = Math.round((dataUrl.length * 3) / 4 / 1024);
    return '<img class="msg-img" loading="lazy" decoding="async" src="' + escapeHtml(dataUrl) + '"' +
      ' alt="' + escapeHtml(mt || 'image') + '"' +
      ' title="' + escapeHtml((mt || 'image') + (kb ? '\nstored: ~' + kb + ' KB' : '') + '\n---\n> click opens it full size') + '">';
  }
  if (typeof src.url === 'string' && src.url) {
    return '<div class="block-note">[image \u00b7 remote \u00b7 ' + escapeHtml(src.url.slice(0, 120)) + ' \u2014 not fetched]</div>';
  }
  return '<div class="block-note">[image' + (mt ? ' \u00b7 ' + escapeHtml(mt) : '') + ']</div>';
}

// The request as sent, message by message. Plainer than the session's
// reading: here the role IS a wire fact, so it is named.
function renderTurn(role, content, tag) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content : []);
  const inner = renderBlockRun(blocks, (b) => renderBlock(b, role === 'assistant'));
  return '<div class="msg msg-' + escapeHtml(String(role)) + '"><div class="msg-role">' + escapeHtml(String(role)) + (tag ? ' \u00b7 ' + escapeHtml(tag) : '') + '</div>' + inner + '</div>';
}

function renderSystem(system) {
  const blocks = typeof system === 'string' ? [{ type: 'text', text: system }] : system;
  if (!Array.isArray(blocks) || !blocks.length) return '';
  let total = 0;
  let body = '';
  for (const b of blocks) {
    const text = (b && b.text) || '';
    total += text.length;
    const cc = b && b.cache_control
      ? '<div class="cc-tag">cache_control: ' + escapeHtml(b.cache_control.type + (b.cache_control.ttl ? ' ' + b.cache_control.ttl : '')) + '</div>'
      : '';
    body += '<div class="sys-block">' + cc + textBlock(text) + '</div>';
  }
  return fold('System prompt', fmtCompact(total) + ' chars in ' + blocks.length + ' block' + (blocks.length === 1 ? '' : 's'), body, 'box');
}

function renderTools(tools) {
  let body = '';
  for (const t of tools) {
    const desc = String((t && t.description) || '').split('\n')[0];
    body += '<div class="tool-row"><span class="tool-name">' + escapeHtml((t && t.name) || '?') + '</span><span class="tool-desc">' + escapeHtml(desc.slice(0, 200)) + '</span></div>';
  }
  const names = tools.map(t => (t && t.name) || '?').slice(0, 8).join(', ') + (tools.length > 8 ? ', \u2026' : '');
  return fold(tools.length + ' tool' + (tools.length === 1 ? '' : 's'), names, body, 'box');
}

function renderConversation(pair) {
  const req = pair.request.body || {};
  let html = '';
  if (req._cctrace_stub) {
    // This request body is a STUB. Either the render fold put it away
    // (src/fold.ts: a later request re-sent this history, or the page's
    // body budget ran out) or cctrace compact folded it on disk. The
    // response below is untouched — neither folds responses.
    const why = req.kind === 'budgeted' ? 'folded to fit the page'
      : req.kind === 'meta' ? 'folded to a byte count'
      : 'superseded \u2014 a later request re-sent this history';
    html += '<div class="block-note">request body ' + why + ' \u00b7 ' +
      (req.historyLen || 0) + ' history turns, ' + fmtBytes(req.droppedBytes || 0) + ' not on the page' +
      (req.keptPairId ? ' \u00b7 <a href="#/p/' + encodeURIComponent(req.keptPairId) + '">full history</a>' : '') +
      (VIEW_RUN || !IS_SNAPSHOT ? ' \u00b7 <a class="unfold" data-unfold="' + escapeHtml(pair.id) + '">load the original</a>' : '') +
      '</div>';
  }
  if (wireDialect(pair) === 'openai') {
    // OpenAI dialect: Responses (codex/grok) input[] and Chat Completions
    // (kimi) messages[] both normalize through openaiInput into the same
    // turn/block model, so the folds render identically.
    const input = openaiInput(req);
    const sys = openaiSystemText(input);
    if (sys) html += renderSystem(sys);
    const tools = openaiTools(req);
    if (tools.length) html += renderTools(tools);
    for (const t of normalizeOpenaiTurns(input)) {
      html += renderTurn(t.role, t.blocks, '');
    }
    const done = openaiCompleted(pair);
    let rblocks = [];
    for (const item of (done && done.output) || []) rblocks = rblocks.concat(openaiBlocks(item));
    if (rblocks.length) html += renderTurn('assistant', rblocks, 'response');
    if (!html) return '';
    return '<div class="section"><h3>Conversation</h3>' + html + '</div>';
  }
  if (req.system) html += renderSystem(req.system);
  if (Array.isArray(req.tools) && req.tools.length) html += renderTools(req.tools);
  for (const msg of (Array.isArray(req.messages) ? req.messages : [])) {
    html += renderTurn(msg.role, msg.content, '');
  }
  const resp = pair.response;
  if (resp) {
    let blocks = null;
    if (resp.body && Array.isArray(resp.body.content)) blocks = resp.body.content;
    else if (resp.bodyRaw) blocks = assembleAssistant(parseSse(resp.bodyRaw));
    if (blocks && blocks.length) html += renderTurn('assistant', blocks, 'response');
  }
  if (!html) return '';
  return '<div class="section"><h3>Conversation</h3>' + html + '</div>';
}

function relTime(iso) {
  const d = new Date(iso).getTime() - Date.now();
  if (!isFinite(d)) return '';
  const abs = Math.abs(d);
  const h = Math.floor(abs / 3600000), m = Math.floor((abs % 3600000) / 60000);
  const s = h >= 24 ? Math.floor(h / 24) + 'd ' + (h % 24) + 'h' : h > 0 ? h + 'h ' + m + 'm' : m + 'm';
  return d >= 0 ? 'in ' + s : s + ' ago';
}

// The usage-limit "resets in Xh Ym" is a countdown against wall-clock,
// not against the capture: tick every rendered instance so a page left
// open stays truthful (a lapsed window flips to "Nm ago").
setInterval(() => {
  for (const el of document.querySelectorAll('[data-resets]')) {
    const r = relTime(el.dataset.resets);
    if (r) el.textContent = 'resets ' + r;
  }
}, 30000);

function renderUsagePanel(pair) {
  const u = extractUsageInfo(pair);
  if (!u || !u.limits.length) return '';
  let rows = '';
  for (const l of u.limits) {
    const pct = typeof l.percent === 'number' ? l.percent : 0;
    const cls = (l.severity && l.severity !== 'normal') || pct >= 90 ? 'err' : pct >= 75 ? 'warn' : 'ok';
    rows += '<div class="ubar-row">' +
      '<span class="ubar-label">' + escapeHtml(l.label) + '</span>' +
      '<span class="ubar"><span class="ubar-fill ' + cls + '" style="width:' + Math.min(100, pct) + '%"></span></span>' +
      '<span class="ubar-pct">' + pct + '%</span>' +
      '<span class="ubar-resets"' + (l.resetsAt ? ' title="' + escapeHtml(l.resetsAt) + '" data-resets="' + escapeHtml(l.resetsAt) + '"' : '') + '>' +
      (l.resetsAt ? 'resets ' + relTime(l.resetsAt) : '') + '</span>' +
    '</div>';
  }
  if (u.credits) {
    const d = Math.pow(10, u.credits.decimalPlaces);
    rows += '<div class="ubar-row"><span class="ubar-label">credits</span><span class="ubar-pct" data-mask="usage" style="flex:none">' +
      (u.credits.used / d) + ' / ' + (u.credits.limit / d) + ' ' + escapeHtml(u.credits.currency) + '</span></div>';
  }
  return '<div class="section"><h3>Usage limits</h3>' + rows + '</div>';
}

// ---- Headers section (DevTools-style): General + parsed k/v tables ----

function hdrRawText(headers) {
  const keys = Object.keys(headers || {}).sort();
  return keys.map(k => k + ': ' + headers[k]).join('\n');
}

function hdrRows(entries) {
  let rows = '';
  for (const [k, v] of entries) {
    rows += '<div class="hdr-row"><span class="hdr-k">' + escapeHtml(k) + '</span><span class="hdr-v">' + escapeHtml(String(v)) + '</span></div>';
  }
  return rows || '<div class="block-note">none</div>';
}

// Both views render up front (headers are small); the raw toggle is pure
// CSS via data-alt. Copy always copies the raw "name: value" text.
function hdrFold(title, headers, open) {
  const keys = Object.keys(headers || {}).sort();
  return '<details class="fold box hdr-fold"' + (open ? ' open' : '') + '>' +
    '<summary><span class="fold-title">' + escapeHtml(title) + '</span>' +
    '<span class="fold-hint">' + keys.length + '</span>' +
    '<button class="fold-btn" onclick="copyFold(event, this)" title="Copy headers">copy</button>' +
    '<button class="fold-btn" onclick="toggleHdrRaw(event, this)" title="raw headers&#10;The block as text, unparsed \u2014 the form you paste into curl.">raw</button>' +
    '</summary><div class="fold-body">' +
    '<div class="hdr-table">' + hdrRows(keys.map(k => [k, headers[k]])) + '</div>' +
    '<pre class="hdr-pre" data-copy>' + escapeHtml(hdrRawText(headers)) + '</pre>' +
    '</div></details>';
}

window.toggleHdrRaw = function(ev, btn) {
  ev.preventDefault(); ev.stopPropagation();
  const det = btn.closest('details');
  det.dataset.alt = det.dataset.alt === '1' ? '' : '1';
  btn.textContent = det.dataset.alt === '1' ? 'parsed' : 'raw';
  det.open = true;
};

window.copyFold = function(ev, btn) {
  ev.preventDefault(); ev.stopPropagation();
  const det = btn.closest('details');
  const src = det.querySelector('[data-copy]');
  navigator.clipboard.writeText(src ? src.textContent : '').then(function() {
    btn.classList.add('copied');
    const was = btn.textContent;
    btn.textContent = 'copied';
    setTimeout(function() { btn.classList.remove('copied'); btn.textContent = was; }, 1500);
  });
};

// Copy a fold's body: the pretty JSON of a tool_use / body fold, the full
// system-prompt text, etc. Lazy raw folds (data-raw) are filled first so
// there is something to copy. The button lives in the summary and stops
// the click from toggling the fold.
window.copyFoldBody = function(ev, btn) {
  ev.preventDefault(); ev.stopPropagation();
  const det = btn.closest('details');
  if (det.dataset && det.dataset.raw) fillRaw(det);
  const body = det.querySelector(':scope > .fold-body');
  navigator.clipboard.writeText(body ? body.textContent : '').then(function() {
    btn.classList.add('copied');
    const was = btn.textContent;
    btn.textContent = 'copied';
    setTimeout(function() { btn.classList.remove('copied'); btn.textContent = was; }, 1500);
  });
};

function headersSection(pair) {
  const r = pair.response;
  const s = sizesOf(pair);
  const general = [
    ['request url', pair.request.url],
    ['method', pair.request.method],
    ['status', r ? r.status + '' : 'no response'],
  ];
  try { general.push(['remote host', new URL(pair.request.url).host]); } catch {}
  general.push(['started', fmtDateTime(new Date(pair.request.timestamp * 1000))]);
  general.push(['duration', formatDuration(pair.duration)]);
  const lat = extractLatency(pair);
  if (lat) general.push([lat.isToken ? 'first token' : 'first byte', fmtMs(lat.ms)]);
  if (s && !s.tunneled && (s.up > 0 || s.down > 0)) {
    const ex = s.exact ? '' : ' (estimated)';
    if (s.up > 0) general.push(['request body', fmtBytes(s.up) + ex]);
    if (s.down > 0) general.push(['response body', fmtBytes(s.down) + ex]);
  }
  if (r && r.truncated) general.push(['truncated', 'upstream stream ended early']);
  if (pair.error) {
    general.push(['transport error', pair.error.message + ' (' + pair.error.code + ')']);
    general.push(['route', pair.error.via]);
    general.push(['attempts', String(pair.error.attempts)]);
  }
  let html = '<div class="section"><h3>Headers</h3>';
  // The line above already says url, status and duration; this opens by
  // itself only when something went wrong.
  const trouble = !r || r.status >= 400 || r.truncated || pair.error;
  html += '<details class="fold box"' + (trouble ? ' open' : '') + '><summary><span class="fold-title">general</span></summary>' +
    '<div class="fold-body"><div class="hdr-table">' + hdrRows(general) + '</div></div></details>';
  if (r) html += hdrFold('response headers', r.headers, false);
  html += hdrFold('request headers', pair.request.headers, false);
  return html + '</div>';
}

// Raw payloads render lazily on first expand — a full Claude Code request
// body can be megabytes of JSON, so we only stringify when asked. Each
// fold has two modes (data-alt refills the body): pretty JSON vs the
// as-logged text for bodies, raw text vs parsed events for the SSE
// stream. "Raw" for a JSON body is the trace's decoded body re-serialized
// (single line), not the original wire bytes — those aren't stored.
function rawFold(title, kind, open, altLabel) {
  return '<details class="fold box" data-raw="' + kind + '"' + (open ? ' open' : '') + '>' +
    '<summary><span class="fold-title">' + escapeHtml(title) + '</span><span class="fold-hint"></span>' +
    (altLabel ? '<button class="fold-btn" data-alt-label="' + escapeHtml(altLabel) + '" onclick="toggleRawMode(event, this)">' + escapeHtml(altLabel) + '</button>' : '') +
    '<button class="fold-btn" onclick="copyFoldBody(event, this)" title="Copy contents">copy</button>' +
    '</summary><div class="fold-body"></div></details>';
}

function rawSections(pair) {
  const r = pair.response;
  // For categories with a rich view the raw payloads stay collapsed; for
  // everything else the bodies are the content, so open them.
  const rich = pair._cat === 'messages' || pair._cat === 'tokens' || pair._cat === 'usage';
  let html = '<div class="section"><h3>Body</h3>';
  if (pair.request.body && pair.request.body._cctrace_stub && (VIEW_RUN || !IS_SNAPSHOT)) {
    html += '<div class="block-note">Request body stored on disk. <a class="unfold" data-unfold="' + escapeHtml(pair.id) + '">load the original</a></div>';
  }
  let any = false;
  if (pair.request.body != null) { html += rawFold('request body', 'req-body', !rich, 'raw'); any = true; }
  if (r) {
    if (r.body != null) { html += rawFold('response body', 'resp-body', !rich, 'raw'); any = true; }
    if (r.bodyRaw) { html += rawFold('response stream (SSE)', 'resp-raw', false, 'events'); any = true; }
  } else {
    html += '<div class="block-note err">request failed &mdash; no response received</div>';
    any = true;
  }
  if (!any) html += '<div class="block-note">no body</div>';
  return html + '</div>';
}

window.toggleRawMode = function(ev, btn) {
  ev.preventDefault(); ev.stopPropagation();
  const det = btn.closest('details');
  det.dataset.alt = det.dataset.alt === '1' ? '' : '1';
  btn.textContent = det.dataset.alt === '1' ? 'pretty' : btn.dataset.altLabel;
  const body = det.querySelector(':scope > .fold-body');
  if (body) { body.dataset.filled = ''; body.innerHTML = ''; }
  det.open = true;
  fillRaw(det);
};

function rawText(v) {
  return typeof v === 'string' ? v : (JSON.stringify(v) || '');
}

function fillRaw(det) {
  const body = det.querySelector(':scope > .fold-body');
  if (!body || body.dataset.filled) return;
  const pair = detailOriginal && detailOriginal.id === detailId ? detailOriginal : pairs.find(p => p.id === detailId);
  if (!pair) return;
  body.dataset.filled = '1';
  const kind = det.dataset.raw;
  const alt = det.dataset.alt === '1';
  let out = '';
  if (kind === 'req-body') out = preBlock(alt ? escapeHtml(rawText(pair.request.body)) : formatJson(pair.request.body));
  else if (kind === 'resp-body') out = preBlock(alt ? escapeHtml(rawText(pair.response.body)) : formatJson(pair.response.body));
  else if (kind === 'resp-raw') {
    const raw = String(pair.response.bodyRaw || '');
    if (alt) {
      // Parsed events preview: one pretty JSON object per SSE data line.
      const events = parseSse(raw.slice(0, 400000));
      out = preBlock(escapeHtml(events.map(e => JSON.stringify(e, null, 2)).join('\n\n')) +
        (raw.length > 400000 ? '\n... (truncated)' : ''));
    } else {
      out = preBlock(escapeHtml(raw.slice(0, 200000)) + (raw.length > 200000 ? '\n... (truncated)' : ''));
    }
  }
  body.innerHTML = out;
}

detailEl.addEventListener('toggle', (e) => {
  const det = e.target;
  if (det && det.dataset && det.dataset.raw && det.open) fillRaw(det);
}, true);

// Unfold one stub: the fold left this body OFF the page, it never
// destroyed it, so the wire bytes are a fetch away on a /view/<run-id>
// route (server.ts streams the trace for that one pair). Only this
// pair's body is replaced — the session view keeps reading the folded
// page, which is what makes the whole session cheap to hold.
detailEl.addEventListener('click', async (e) => {
  const a = e.target && e.target.closest && e.target.closest('a.unfold');
  if (!a || (!VIEW_RUN && IS_SNAPSHOT)) return;
  e.preventDefault();
  const id = a.getAttribute('data-unfold');
  if (!id || a.dataset.busy) return;
  a.dataset.busy = '1';
  a.textContent = 'loading\u2026';
  try {
    const res = await fetch(VIEW_RUN ? '/view/' + encodeURIComponent(VIEW_RUN) + '/pair/' + encodeURIComponent(id) : '/api/pair/' + encodeURIComponent(id));
    if (!res.ok) throw new Error(String(res.status));
    const full = await res.json();
    const p = pairs.find(x => x.id === id);
    if (!p || !full || !full.request || (full.request.body && full.request.body._cctrace_stub)) throw new Error('original body unavailable');
    if (detailId !== id) return;
    detailOriginal = { ...full, _cat: p._cat };
    openDetail(id);
  } catch (err) {
    delete a.dataset.busy;
    a.textContent = 'could not load \u2014 retry';
  }
});
