import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { InstanceInfo } from "./instances";

// Whose quota a run spends, and who that is. Both are on the wire, so nobody
// is asked and nothing is configured: every reply says which organization it
// was charged to, and the client itself asks its provider who it is (Claude
// Code when it starts, Codex when it polls its usage).

/**
 * Who paid for one MODEL CALL, as a key, or "" when the call does not say.
 *
 *  - Claude: `<organization>/<user>`. The organization is in the REPLY, so it
 *    is the one that was charged. The user is what the client believes
 *    (metadata.user_id), and that is stale after a change of credentials: it
 *    only tells the members of a team apart (accountCard).
 *  - A client whose wire table names an account header (Codex): its value.
 *  - A served call that names no account, with an API key or through a relay:
 *    `@<host>`, which is all there is to know.
 *
 * Inlined into the page.
 */
export function accountOf(pair: any, wire?: any): string {
  const req = pair && pair.request, res = pair && pair.response;
  if (!req || !res) return "";
  const spec = wire && pair.client ? wire[pair.client] : null;
  const named = spec && spec.accountHeader && req.headers && req.headers[spec.accountHeader];
  if (named) return String(named);
  const org = res.headers && res.headers["anthropic-organization-id"];
  if (org) {
    const uid = req.body && req.body.metadata && req.body.metadata.user_id;
    let user = "";
    if (typeof uid === "string") {
      if (uid.charAt(0) === "{") {
        try { user = String(JSON.parse(uid).account_uuid || ""); } catch {}
      } else {
        const m = /_account_([0-9a-f*-]{8,})_session_/i.exec(uid);
        if (m) user = m[1]!;
      }
    }
    return org + (user ? "/" + user : "");
  }
  if (!(res.status >= 200 && res.status < 300)) return "";
  const host = /^\w+:\/\/([^/?#]+)/.exec(req.url || "");
  return host ? "@" + host[1] : "";
}

/**
 * What the provider said is used of the account's limits, off one reply:
 * `[{ k, pct, resetsAt }]` with the reset in epoch ms. Every reply to a
 * subscription carries it, so it is as fresh as the last model call.
 * Inlined into the page.
 */
export function quotaOf(pair: any): any {
  const h = pair && pair.response && pair.response.headers;
  if (!h) return null;
  const out: any[] = [];
  const add = (k: string, pct: number, reset: any) => {
    const at = parseFloat(reset);
    if (k && isFinite(pct) && pct >= 0) out.push({ k, pct: Math.round(pct), resetsAt: isFinite(at) ? at * 1000 : 0 });
  };
  for (const k of ["5h", "7d"]) add(k, parseFloat(h["anthropic-ratelimit-unified-" + k + "-utilization"]) * 100, h["anthropic-ratelimit-unified-" + k + "-reset"]);
  // Codex names its two windows by their length in minutes.
  for (const w of ["primary", "secondary"]) {
    const min = parseFloat(h["x-codex-" + w + "-window-minutes"]);
    add(min > 0 ? (min % 1440 ? Math.round(min / 60) + "h" : min / 1440 + "d") : "", parseFloat(h["x-codex-" + w + "-used-percent"]), h["x-codex-" + w + "-reset-at"]);
  }
  return out.length ? out : null;
}

// ---- who that is ----

export interface Identity { email: string; plan: string; at: number }
/** Account key -> who it is, as the provider last said. */
export type Accounts = Record<string, Identity>;

/**
 * The provider's own answer to "who am I", when this pair is one:
 * Claude Code's bootstrap, Codex's usage poll. The plan is in the wire's words
 * ("max 5x", "team", "plus").
 */
export function identityOf(pair: any): { key: string; email: string; plan: string } | null {
  const url = String(pair?.request?.url || "").split("?")[0]!;
  const claude = /^https:\/\/api\.anthropic\.com\/api\/claude_cli\/bootstrap$/.test(url);
  if (!claude && !/^https:\/\/chatgpt\.com\/backend-api\/(wham|codex)\/usage$/.test(url)) return null;
  let body = pair.response?.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return null; } }
  const text = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120) : "");
  const a = claude ? body?.oauth_account : body;
  if (!a || typeof a !== "object") return null;
  const org = text(a.organization_uuid), user = text(a.account_uuid);
  const key = claude ? org && user && org + "/" + user : text(a.account_id);
  const email = text(claude ? a.account_email : a.email);
  // Masked at capture (--redact-ids): it is not to be known, so it is not.
  if (!key || !email.includes("@") || /[*\[]/.test(key + email)) return null;
  const size = /_(\d+x)$/.exec(text(a.user_rate_limit_tier) || text(a.organization_rate_limit_tier))?.[1] ?? "";
  const plan = claude ? [text(a.organization_type).replace(/^claude_/, ""), size].filter(Boolean).join(" ") : text(a.plan_type);
  return { key, email, plan };
}

const file = (dataDir: string) => join(dataDir, "accounts.json");

export function readAccounts(dataDir: string): Accounts {
  const out: Accounts = Object.create(null);
  try {
    for (const [k, v] of Object.entries<any>(JSON.parse(readFileSync(file(dataDir), "utf8")) ?? {})) {
      if (typeof v?.email === "string" && v.email.includes("@")) out[k] = { email: v.email, plan: String(v.plan || ""), at: +v.at || 0 };
    }
  } catch { /* none yet */ }
  return out;
}

const REFRESH_MS = 24 * 3600_000;
/** Remember who an account is, for every run of it. The newest answer stands,
 * also when an older trace is read later. True when something changed. */
export function learnAccount(dataDir: string, pair: any): boolean {
  const who = identityOf(pair);
  if (!who) return false;
  const all = readAccounts(dataDir), had = all[who.key];
  const at = Math.round((pair.response?.timestamp || pair.request.timestamp) * 1000) || 0;
  const news = !had || (at > had.at && (had.email !== who.email || had.plan !== who.plan));
  if (!news && !(at > had!.at + REFRESH_MS)) return false;
  all[who.key] = { email: who.email, plan: who.plan, at };
  const tmp = `${file(dataDir)}.${process.pid}.tmp`;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file(dataDir));
  } catch {
    try { unlinkSync(tmp); } catch { /* never written */ }
    return false;
  }
  return news;
}

/**
 * How an account is shown: `{ id, name, email, plan }`. The name is the part
 * of the email before the @, or more of it when two accounts would read the
 * same. `id` is the same for every key of one account.
 *
 * The organization that was charged decides. Only when it has several known
 * members does the user the client named pick one. Inlined into the page.
 */
export function accountCard(all: any, key: string): any {
  const k = String(key || ""), dir = all || {};
  const org = k.split("/")[0]!;
  let id = k;
  if (!dir[k]) {
    const members = Object.keys(dir).filter((x) => x.split("/")[0] === org);
    if (members.length < 2) id = members[0] || org;
  }
  const who = dir[id];
  if (!who) return { id, name: k.charAt(0) === "@" ? k.slice(1) : org.slice(0, 8), email: "", plan: "" };
  const local = (e: string) => e.slice(0, e.indexOf("@"));
  let name = local(who.email), same = false;
  for (const x in dir) {
    if (x === id) continue;
    if (dir[x].email === who.email) same = true;
    else if (local(dir[x].email) === local(who.email)) name = who.email;
  }
  // One login, two organizations, two quotas.
  if (same) name += " " + (who.plan || org.slice(0, 8));
  return { id, name, email: who.email, plan: who.plan };
}

/** The accounts of one run with what it spent on each, the newest first. A run
 * that changed accounts brings its own split; any other spent all on one. */
export function runAccounts(run: any, all: Accounts): any[] {
  const total = { tokens: (run.tokensIn || 0) + (run.tokensOut || 0), costUsd: run.costUsd || 0 };
  const split = Object.entries<any>(run.spend || (run.account ? { [run.account]: total } : {}));
  const out: any[] = [];
  for (const [key, s] of split.sort((a, b) => Number(b[0] === run.account) - Number(a[0] === run.account))) {
    const card = accountCard(all, key), had = out.find((a) => a.id === card.id);
    if (had) { had.tokens += s.tokens; had.costUsd += s.costUsd; }
    else out.push({ ...card, tokens: s.tokens, costUsd: s.costUsd });
  }
  return out;
}

export interface AccountTotal { id: string; name: string; email: string; plan: string; runs: number; tokens: number; costUsd: number; live: string[]; quota?: InstanceInfo["quota"] }
/** The registry by account: live ones first, then by cost. */
export function accountTotals(runs: InstanceInfo[], all: Accounts): AccountTotal[] {
  const by = new Map<string, AccountTotal>();
  for (const r of runs) {
    runAccounts(r, all).forEach((s, i) => {
      let a = by.get(s.id);
      if (!a) by.set(s.id, a = { id: s.id, name: s.name, email: s.email, plan: s.plan, runs: 0, tokens: 0, costUsd: 0, live: [] });
      a.runs++;
      a.tokens += s.tokens;
      a.costUsd += s.costUsd;
      if (i) return; // the limits and "live" are the newest account's
      if (!r.endedAt) a.live.push(r.project);
      if (r.quota && (!a.quota || r.quota.at > a.quota.at)) a.quota = r.quota;
    });
  }
  return [...by.values()].sort((a, b) => b.live.length - a.live.length || b.costUsd - a.costUsd);
}
