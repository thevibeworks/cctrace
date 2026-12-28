import { describe, test, expect, afterEach } from "bun:test";
import { redactHeaders, redactBody, redactUrl, redactPair, setIdentityRedaction } from "../src/redact";
import type { TracePair } from "../src/types";

// Identity-id masking is per-run module state — every test here must leave
// it at the default (off) or unrelated tests inherit the toggle.
afterEach(() => setIdentityRedaction(false));

// Identity ids (session/user/device uuids) are NOT credentials: unmasked by
// default so sid-keyed continuity (view-by-sid, registry catalog, cross-run
// merges) works on real ids; --redact-ids opts in for shareable traces.
describe("identity ids — opt-in masking", () => {
  const SID = "8004196c-1234-4abc-9def-0123456789ab";
  const body = { metadata: { user_id: SID }, session_id: SID };

  test("session/user uuids pass through UNMASKED by default", () => {
    const out = JSON.stringify(redactBody(body));
    expect(out).toContain(SID);
    const hdrs = redactHeaders({ "x-claude-code-session-id": SID });
    expect(hdrs["x-claude-code-session-id"]).toBe(SID);
  });

  test("setIdentityRedaction(true) masks identity uuids in bodies and headers", () => {
    setIdentityRedaction(true);
    const out = JSON.stringify(redactBody(body));
    expect(out).not.toContain(SID);
    expect(out).toContain("8004196c-****");
    const hdrs = redactHeaders({ "x-claude-code-session-id": SID });
    expect(hdrs["x-claude-code-session-id"]).toBe("8004196c-****-****-****-************");
  });

  test("on, the replies that say who the account is keep no email; off, they do", () => {
    const pair: any = { request: { url: "https://api.anthropic.com/api/claude_cli/bootstrap", headers: {} }, response: { status: 200, headers: {}, body: {
      oauth_account: { account_email: "ada@example.com", organization_name: "ada@example.com's Organization", organization_type: "claude_max" },
    } } };
    expect(JSON.stringify(redactPair(pair))).toContain("ada@example.com");
    setIdentityRedaction(true);
    expect((redactPair(pair).response as any).body.oauth_account).toEqual({ account_email: "[REDACTED]", organization_name: "[REDACTED]'s Organization", organization_type: "claude_max" });
    const usage: any = { request: { url: "https://chatgpt.com/backend-api/wham/usage", headers: {} }, response: { status: 200, headers: {}, body: '{"email":"ada@example.com","plan_type":"plus"}' } };
    expect((redactPair(usage).response as any).body).toBe('{"email":"[REDACTED]","plan_type":"plus"}');
  });

  test("credentials stay redacted with identity masking OFF", () => {
    const out = JSON.stringify(redactBody({ access_token: "ACCESS_LEAK", session_id: SID }));
    expect(out).not.toContain("ACCESS_LEAK");
    expect(out).toContain(SID);
  });

  // Synthetic, in the observed shape of a 2.1.3xx model call: identity that
  // is a name or a path, not an id, under safeguards[].classifier_context.
  const safeguardsPair = (): TracePair =>
    ({
      id: "s1",
      request: {
        timestamp: 1,
        method: "POST",
        url: "https://api.anthropic.com/v1/messages",
        headers: {},
        body: {
          model: "claude-fable-5-2",
          messages: [
            { role: "user", content: "hello" },
            // A tool call whose input happens to use the same key names is
            // conversation, not the classifier payload: never masked.
            { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "Configure", input: { home_dir: "/srv/app", git_state: "clean" } }] },
          ],
          safeguards: [
            {
              type: "dangerous_tool_use",
              classifier_context: {
                v: 1,
                platform: "linux",
                permission_mode: "default",
                user_identity: "Pat Example (pat-handle)",
                home_dir: "/home/pat-example",
                live_cwd: "/home/pat-example/src/secret-project",
                git_state: { cwd: "/home/pat-example/src/secret-project", root: "/home/pat-example/src/secret-project", branch: "pat/private-branch", default_branch: "main", status: "clean", visibility: "private" },
                trusted_directories: { primary: "/home/pat-example/src/secret-project", additional: ["/home/pat-example/notes"], network: [], block_reads_outside_working_directories: false },
                rule_roots: { userSettings: "/home/pat-example/.claude/settings.json" },
                rules: { allow: ["Bash(ls /home/pat-example/src:*)"] },
                // A key no denylist named: the environment the auto mode sees.
                auto_mode: { environment: ["Working in /home/pat-example/src/secret-project on pat-laptop"] },
                refused_calls: [{ tool: "Bash", input: "cat /home/pat-example/.netrc" }],
                restricted: false,
                classify_all_shell: true,
              },
            },
          ],
        },
      },
      response: { timestamp: 2, status: 200, headers: {}, bodyRaw: "event: message_stop\ndata: {}\n\n" },
      duration: 1,
      loggedAt: "x",
    }) as unknown as TracePair;

  test("--redact-ids keeps only the classifier context's allowlist: every other value goes whole", () => {
    setIdentityRedaction(true);
    const out = redactPair(safeguardsPair());
    const json = JSON.stringify(out);
    for (const leak of ["pat-example", "Pat Example", "pat-handle", "pat-laptop", "secret-project", "private-branch", "settings.json", ".netrc"]) {
      expect(json).not.toContain(leak);
    }
    const ctx = (out.request.body as any).safeguards[0].classifier_context;
    expect(ctx).toEqual({
      v: 1, platform: "linux", permission_mode: "default",
      user_identity: "[REDACTED]", home_dir: "[REDACTED]", live_cwd: "[REDACTED]", git_state: "[REDACTED]",
      trusted_directories: "[REDACTED]", rule_roots: "[REDACTED]", rules: "[REDACTED]", auto_mode: "[REDACTED]",
      refused_calls: "[REDACTED]", restricted: false, classify_all_shell: true,
    });
    // Only under safeguards: the conversation keeps its own keys.
    const msgs = (out.request.body as any).messages;
    expect(msgs[0].content).toBe("hello");
    expect(msgs[1].content[0].input).toEqual({ home_dir: "/srv/app", git_state: "clean" });
  });

  test("without --redact-ids the safeguards context is captured as sent", () => {
    const json = JSON.stringify(redactPair(safeguardsPair()));
    expect(json).toContain("/home/pat-example");
    expect(json).toContain("pat/private-branch");
  });
});

describe("redactHeaders", () => {
  test("masks authorization with a first-10/last-4 preview", () => {
    const out = redactHeaders({ authorization: "Bearer sk-ant-oat01-SECRETMIDDLE-TAIL" });
    expect(out.authorization).not.toContain("SECRETMIDDLE");
    expect(out.authorization).toContain("...");
  });

  test("fully masks short secret values", () => {
    const out = redactHeaders({ "x-api-key": "short" });
    expect(out["x-api-key"]).toBe("[REDACTED]");
  });

  test("leaves ordinary headers intact", () => {
    const out = redactHeaders({ "content-type": "application/json" });
    expect(out["content-type"]).toBe("application/json");
  });
});

describe("redactBody (object)", () => {
  test("masks OAuth token fields", () => {
    const out = redactBody({ access_token: "at-SECRET", refresh_token: "rt-SECRET", token_type: "Bearer" }) as Record<string, unknown>;
    expect(out.access_token).toBe("[REDACTED]");
    expect(out.refresh_token).toBe("[REDACTED]");
    expect(out.token_type).toBe("Bearer"); // not a credential field
  });

  test("masks nested and client_secret", () => {
    const out = redactBody({ data: { client_secret: "cs-SECRET", nested: { api_key: "ak-SECRET" } } }) as any;
    expect(out.data.client_secret).toBe("[REDACTED]");
    expect(out.data.nested.api_key).toBe("[REDACTED]");
  });

  test("does NOT touch /v1/messages content (keys are role/content/system)", () => {
    const body = { model: "claude", system: "you are helpful", messages: [{ role: "user", content: "write code that reads a secret" }] };
    const out = redactBody(body) as any;
    expect(out.messages[0].content).toBe("write code that reads a secret");
    expect(out.system).toBe("you are helpful");
  });
});

describe("redactBody (form-encoded string)", () => {
  test("masks refresh_token in a token-exchange body", () => {
    const out = redactBody("grant_type=refresh_token&refresh_token=rt-SECRET-VALUE&client_id=abc") as string;
    expect(out).not.toContain("rt-SECRET-VALUE");
    expect(out).toContain("client_id=abc");
  });

  test("leaves ordinary text bodies intact", () => {
    const out = redactBody("this is a plain error message, nothing to mask") as string;
    expect(out).toBe("this is a plain error message, nothing to mask");
  });
});

describe("redactUrl", () => {
  test("masks OAuth ?code= in the query string", () => {
    const out = redactUrl("https://api.anthropic.com/oauth/callback?code=AUTHCODE-SECRET&state=xyz");
    expect(out).not.toContain("AUTHCODE-SECRET");
    expect(out).toContain("state=xyz");
  });

  test("leaves credential-free URLs unchanged", () => {
    const url = "https://api.anthropic.com/v1/messages";
    expect(redactUrl(url)).toBe(url);
  });
});

describe("redactPair (end-to-end, the sink guarantee)", () => {
  test("an OAuth token-refresh pair serializes with no live token anywhere", () => {
    const pair: TracePair = {
      id: "x",
      request: {
        timestamp: 1,
        method: "POST",
        url: "https://api.anthropic.com/v1/oauth/token?code=AUTHCODE_LEAK",
        headers: { authorization: "Bearer sk-ant-oat01-HEADER_LEAK-tail", "content-type": "application/json" },
        body: { grant_type: "refresh_token", refresh_token: "REFRESH_LEAK" },
      },
      response: {
        timestamp: 2,
        status: 200,
        headers: { "set-cookie": "session=COOKIE_LEAK" },
        body: { access_token: "ACCESS_LEAK", refresh_token: "REFRESH2_LEAK", expires_in: 3600 },
      },
      duration: 5,
      loggedAt: "now",
    };
    const serialized = JSON.stringify(redactPair(pair));
    for (const leak of ["AUTHCODE_LEAK", "REFRESH_LEAK", "ACCESS_LEAK", "REFRESH2_LEAK", "COOKIE_LEAK", "HEADER_LEAK"]) {
      expect(serialized).not.toContain(leak);
    }
    // Non-secret metadata survives.
    expect(serialized).toContain("3600");
  });

  test("does not mutate the input pair", () => {
    const pair: TracePair = {
      id: "x",
      request: { timestamp: 1, method: "POST", url: "u", headers: { authorization: "Bearer LONGSECRETVALUE123" }, body: { refresh_token: "RT" } },
      response: null,
      duration: 1,
      loggedAt: "now",
    };
    redactPair(pair);
    expect(pair.request.headers.authorization).toBe("Bearer LONGSECRETVALUE123");
    expect((pair.request.body as any).refresh_token).toBe("RT");
  });

  test("a /v1/messages pair keeps its conversation content", () => {
    const pair: TracePair = {
      id: "x",
      request: { timestamp: 1, method: "POST", url: "https://api.anthropic.com/v1/messages", headers: {}, body: { messages: [{ role: "user", content: "hello" }] } },
      response: { timestamp: 2, status: 200, headers: {}, bodyRaw: "data: {\"type\":\"content_block_delta\"}" },
      duration: 1,
      loggedAt: "now",
    };
    const out = redactPair(pair);
    expect((out.request.body as any).messages[0].content).toBe("hello");
    expect(out.response?.bodyRaw).toContain("content_block_delta");
  });
});
