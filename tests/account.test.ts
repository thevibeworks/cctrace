import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { accountCard, accountOf, accountTotals, identityOf, learnAccount, quotaOf, readAccounts, runAccounts } from "../src/account";
import { wireTables } from "../src/clients";
import { createTraceSummary } from "../src/report";
import { renderSnapshot } from "../src/ui";
import { bootPage } from "./dom-stub";

const U1 = "aaaaaaaa-0000-4000-8000-000000000001", U2 = "bbbbbbbb-0000-4000-8000-000000000002";
const O1 = "11111111-0000-4000-8000-000000000001", O2 = "22222222-0000-4000-8000-000000000002";
const URL_ = "https://api.anthropic.com/v1/messages?beta=true";
const call = (user: string, org: string, over: any = {}): any => ({
  id: "p" + Math.random(), client: "claude", duration: 1, loggedAt: "",
  request: { timestamp: 1, method: "POST", url: URL_, headers: {}, body: { model: "claude-opus-5-6", metadata: { user_id: JSON.stringify({ account_uuid: user, session_id: "s" }) } } },
  response: { timestamp: 2, status: 200, headers: org ? { "anthropic-organization-id": org } : {}, body: { model: "claude-opus-5-6", usage: { input_tokens: 1_000_000, output_tokens: 0 } } }, ...over,
});
const boot = (user: string, org: string, email: string, at = 100, over: any = {}): any => ({
  request: { timestamp: at, url: "https://api.anthropic.com/api/claude_cli/bootstrap?x=1", headers: {} },
  response: { timestamp: at, status: 200, headers: {}, body: { oauth_account: { account_uuid: user, account_email: email, organization_uuid: org, organization_type: "claude_max", organization_rate_limit_tier: "default_claude_max_5x", ...over } } },
});
const codexUsage = (body: any): any => ({ request: { timestamp: 5, url: "https://chatgpt.com/backend-api/wham/usage", headers: {} }, response: { timestamp: 5, status: 200, headers: {}, body } });
const dir = () => mkdtempSync(join(tmpdir(), "cctrace-acct-"));

describe("who paid for a model call", () => {
  test("the organization the REPLY names, with the user the client believes it is", () => {
    expect(accountOf(call(U1, O1))).toBe(`${O1}/${U1}`);
    expect(accountOf(call(U1, O1, { request: { ...call(U1, O1).request, body: { metadata: { user_id: `user_ab_account_${U1}_session_x` } } } }))).toBe(`${O1}/${U1}`);
    expect(accountOf(call("", O1))).toBe(O1);
  });
  test("codex names it in a header; an API key or a relay leaves the host; a call nobody served says nothing", () => {
    expect(accountOf({ client: "codex", request: { headers: { "chatgpt-account-id": "acc-1" } }, response: { status: 200 } }, wireTables())).toBe("acc-1");
    expect(accountOf({ client: "codex", request: { url: "https://relay.example.com/responses", headers: {} }, response: { status: 200, headers: {} } }, wireTables())).toBe("@relay.example.com");
    expect(accountOf(call(U1, "", { response: { status: 529, headers: {} } }))).toBe("");
    expect(accountOf(call(U1, O1, { response: null }))).toBe("");
    expect(accountOf(null)).toBe("");
  });
  test("limits come off the reply, claude's by name and codex's by the length of its windows", () => {
    expect(quotaOf({ response: { headers: {
      "anthropic-ratelimit-unified-5h-utilization": "0.03", "anthropic-ratelimit-unified-5h-reset": "1798449600",
      "anthropic-ratelimit-unified-7d-utilization": "0.915", "anthropic-ratelimit-unified-7d-reset": "1798646400",
    } } })).toEqual([{ k: "5h", pct: 3, resetsAt: 1798449600000 }, { k: "7d", pct: 92, resetsAt: 1798646400000 }]);
    expect(quotaOf({ response: { headers: {
      "x-codex-primary-used-percent": "98", "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": "1797666043",
      "x-codex-secondary-used-percent": "0", "x-codex-secondary-window-minutes": "0", "x-codex-secondary-reset-at": "",
    } } })).toEqual([{ k: "7d", pct: 98, resetsAt: 1797666043000 }]);
    expect(quotaOf({ response: { headers: {} } })).toBeNull();
  });
});

describe("who that is, in the provider's own words", () => {
  test("claude's bootstrap and codex's usage poll say it; other requests don't", () => {
    expect(identityOf(boot(U1, O1, "ada@example.com"))).toEqual({ key: `${O1}/${U1}`, email: "ada@example.com", plan: "max 5x" });
    expect(identityOf(boot(U1, O1, "ada@example.com", 1, { organization_type: "claude_team", organization_rate_limit_tier: "default_raven", user_rate_limit_tier: "default_claude_max_20x" }))?.plan).toBe("team 20x");
    expect(identityOf(codexUsage(JSON.stringify({ account_id: "acc-1", email: "ada@example.com", plan_type: "plus" })))).toEqual({ key: "acc-1", email: "ada@example.com", plan: "plus" });
    expect(identityOf(call(U1, O1))).toBeNull();
    expect(identityOf({ ...boot(U1, O1, "ada@example.com"), request: { url: "https://evil.example.com/api/claude_cli/bootstrap" } })).toBeNull();
    expect(identityOf(boot(U1, O1, "[REDACTED]"))).toBeNull();
    expect(identityOf(codexUsage({ detail: "Unauthorized" }))).toBeNull();
  });
  test("the newest answer stands, also when an older trace is read after it", () => {
    const d = dir();
    expect(learnAccount(d, boot(U1, O1, "ada@example.com", 1000))).toBe(true);
    expect(learnAccount(d, boot(U1, O1, "ada@example.com", 1001))).toBe(false);
    expect(learnAccount(d, boot(U1, O1, "old@example.com", 900))).toBe(false);
    expect(readAccounts(d)[`${O1}/${U1}`]).toEqual({ email: "ada@example.com", plan: "max 5x", at: 1000_000 });
    expect(learnAccount(d, boot(U1, O1, "ada@new.example", 2000))).toBe(true);
    expect(readAccounts(d)[`${O1}/${U1}`]!.email).toBe("ada@new.example");
    expect(statSync(join(d, "accounts.json")).mode & 0o077).toBe(0);
    writeFileSync(join(d, "accounts.json"), "{torn");
    expect(Object.keys(readAccounts(d))).toEqual([]);
  });
});

describe("what a person reads", () => {
  const who = (email: string, plan = "max 5x") => ({ email, plan, at: 1 });
  test("credentials were swapped under the client: the charged organization decides, not the user it still names", () => {
    const all = { [`${O1}/${U1}`]: who("ada@example.com"), [`${O2}/${U2}`]: who("bob@example.com") };
    expect(accountCard(all, `${O1}/${U1}`)).toEqual({ id: `${O1}/${U1}`, name: "ada", email: "ada@example.com", plan: "max 5x" });
    expect(accountCard(all, `${O1}/${U2}`)).toEqual(accountCard(all, `${O1}/${U1}`));
    expect(accountCard(all, O2).name).toBe("bob");
  });
  test("a team's members are told apart by the user, and a stranger in it is not given a name", () => {
    const all = { [`${O1}/${U1}`]: who("ada@example.com", "team"), [`${O1}/${U2}`]: who("bob@example.com", "team") };
    expect(accountCard(all, `${O1}/${U2}`).name).toBe("bob");
    expect(accountCard(all, `${O1}/cccccccc`)).toMatchObject({ name: "11111111", email: "" });
  });
  test("two accounts never read the same", () => {
    const all = { a: who("ada@example.com"), b: who("ada@work.example"), c: who("bob@example.com", "plus"), d: who("bob@example.com", "team") };
    expect(["a", "b", "c", "d"].map((k) => accountCard(all, k).name)).toEqual(["ada@example.com", "ada@work.example", "bob plus", "bob team"]);
  });
  test("nobody said who it is: the short id, or the host that served it", () => {
    expect(accountCard({}, `${O1}/${U1}`)).toEqual({ id: O1, name: "11111111", email: "", plan: "" });
    expect(accountCard(undefined, "@relay.example.com").name).toBe("relay.example.com");
  });
});

describe("a run that changed accounts", () => {
  const summary = (...pairs: any[]) => { const s = createTraceSummary({ wire: wireTables() }); pairs.forEach(s.add); return s.stats(); };
  const all = { [`${O1}/${U1}`]: { email: "ada@example.com", plan: "", at: 1 }, [`${O2}/${U2}`]: { email: "bob@example.com", plan: "", at: 1 } };
  test("has each account's own share, and one that didn't has no split", () => {
    expect(summary(call(U1, O1), call(U2, O1)).spend).toBeUndefined(); // one organization, the client's name for the user is late
    const stats = summary(call(U1, O1), call(U1, O2), call(U2, O2));
    const run: any = { ...stats, account: `${O2}/${U2}` };
    expect(runAccounts(run, all).map((a) => [a.name, a.tokens, Math.round(a.costUsd)])).toEqual([["bob", 2_000_000, 8], ["ada", 1_000_000, 4]]);
  });
  test("totals put the money where it was spent, and the limits with the newest account", () => {
    const quota = { at: 9, limits: [{ k: "5h", pct: 40, resetsAt: 0 }] };
    const runs: any[] = [
      { ...summary(call(U1, O1), call(U2, O2)), account: `${O2}/${U2}`, project: "p", quota },
      { account: `${O1}/${U2}`, tokensIn: 5, tokensOut: 5, costUsd: 1, endedAt: "x", project: "q" },
      { project: "silent" },
    ];
    expect(accountTotals(runs, all).map((a) => [a.name, a.runs, a.costUsd, a.live, a.quota?.at])).toEqual([["bob", 1, 4, ["p"], 9], ["ada", 2, 5, [], undefined]]);
  });
});

describe("the page", () => {
  const all = { [`${O1}/${U1}`]: { email: "ada@example.com", plan: "max 5x", at: 1 } };
  test("a served one names the account that was charged; an exported one names nobody", () => {
    const served = bootPage(renderSnapshot([call(U2, O1)], { accounts: all }));
    expect([served.els.acct.textContent, served.els.acct.hidden]).toEqual(["ada", false]);
    expect(served.els.acct.dataset.tip).toBe("ada\nada@example.com\nplan: max 5x");
    const exported = renderSnapshot([call(U2, O1)]);
    expect(exported).not.toContain("ada@example.com");
    expect(bootPage(exported).els.acct.hidden).toBe(true);
  });
});
