import { afterAll, describe, expect, test } from "bun:test";
import http from "http";
import net from "net";
import { bindOptions, bindTo, defaultBind, hostAllowed, hostName, isOpenBind } from "../src/guard";
import { createServer } from "../src/server";
import type { TracePair } from "../src/types";

const pair = { id: "p1", request: { timestamp: 1, method: "GET", url: "https://api.anthropic.com/x", headers: {}, body: null }, response: null } as unknown as TracePair;
const server = createServer({ port: 0, host: "127.0.0.1", allowHosts: ["traces.example.com"], logDir: ".cctrace-test-none", noHistory: true, initialPairs: [pair] });
afterAll(() => server.stop());

/** A raw request: fetch() writes its own Host. */
const ask = (path: string, headers: Record<string, string>, method = "GET") =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((ok, fail) => {
    const r = http.request({ host: "127.0.0.1", port: server.port, path, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c)).on("end", () => ok({ status: res.statusCode!, headers: res.headers, body }));
    });
    r.on("error", fail).end();
  });

/** The handshake a browser sends for `new WebSocket(...)`, and the status line that answers. */
const shake = (headers: Record<string, string>) =>
  new Promise<string>((ok, fail) => {
    const s = net.connect(server.port, "127.0.0.1", () => {
      s.write(["GET /ws HTTP/1.1", ...Object.entries({
        Host: `localhost:${server.port}`, Upgrade: "websocket", Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13", ...headers,
      }).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n"));
    });
    s.once("data", (d) => { ok(d.toString().split("\r\n")[0]!); s.destroy(); }).once("error", fail);
  });

describe("which names the server answers to", () => {
  test("local names and addresses, never a public name", () => {
    for (const h of ["localhost", "localhost:8722", "127.0.0.1:8722", "[::1]:8722", "192.168.1.20:8722", "mybox", "mac.local:80", "cctrace.localhost", "app.orb.local", "LOCALHOST."]) expect([h, hostAllowed(h)]).toEqual([h, true]);
    for (const h of [null, "", "evil.example", "evil.example:8722", "localhost.evil.example", "127.0.0.1.evil.example", "local", "x.localhost.example.", "evil.example#localhost", "a b"].filter((x) => x !== "local")) expect([h, hostAllowed(h)]).toEqual([h, false]);
    expect(hostAllowed("Traces.Example.com:443", ["traces.example.com"])).toBe(true);
    expect(hostAllowed("sub.traces.example.com", ["traces.example.com"])).toBe(false);
    expect(hostName("[::1]:80")).toBe("::1");
  });

  test("a public name gets a refusal that says how to allow it, on every route", async () => {
    for (const path of ["/trace", "/dashboard", "/api/pairs", "/api/runs", "/api/snapshot.html", "/nope"]) {
      const r = await ask(path, { Host: "evil.example:8722" });
      expect([path, r.status]).toEqual([path, 403]);
      expect(r.body).toContain("--allow-host evil.example");
    }
    expect((await ask("/api/pairs", { Host: "traces.example.com" })).status).toBe(200);
    expect((await ask("/api/pairs", { Host: `localhost:${server.port}` })).status).toBe(200);
  });
});

describe("requests from another site", () => {
  const here = () => `localhost:${server.port}`;
  test("cannot open the live socket", async () => {
    expect(await shake({ Origin: "http://any-website.example" })).toContain("403");
    expect(await shake({ Origin: "null" })).toContain("403");
    // Another server on this machine is another site.
    expect(await shake({ Origin: "http://localhost:3000" })).toContain("403");
    expect(await shake({ Host: "evil.example", Origin: "http://evil.example" })).toContain("403");
    expect(await shake({ Origin: `http://${here()}` })).toContain("101");
    expect(await shake({})).toContain("101");
  });

  test("cannot act, with or without a preflight", async () => {
    for (const path of ["/api/purge", "/api/compact", "/api/shutdown", "/api/instances/stop", "/api/store/archive", "/api/pair"]) {
      const r = await ask(path, { Host: here(), Origin: "http://any-website.example", "Content-Type": "text/plain" }, "POST");
      expect([path, r.status, r.body]).toEqual([path, 403, '{"error":"refused: the request comes from another site"}']);
      expect((await ask(path, { Host: here(), "Sec-Fetch-Site": "cross-site" }, "POST")).status).toBe(403);
    }
    // This page, and callers that are not browsers, reach the route itself.
    expect((await ask("/api/instances/stop", { Host: here(), Origin: `http://${here()}` }, "POST")).body).toBe('{"error":"id required"}');
    expect((await ask("/api/instances/stop", { Host: here() }, "POST")).body).toBe('{"error":"id required"}');
  });

  test("cannot embed or frame an answer", async () => {
    const h = (await ask("/trace", { Host: here() })).headers;
    expect(h["cross-origin-resource-policy"]).toBe("same-origin");
    expect(h["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect((await ask("/", { Host: here() })).status).toBe(302);
  });
});

describe("where it listens", () => {
  test("loopback, except in a container with a network of its own", () => {
    expect(defaultBind(false, [])).toBe("127.0.0.1");
    expect(defaultBind(true, ["lo", "eth0"])).toBe("0.0.0.0");
    expect(defaultBind(true, ["lo", "eth0", "docker0", "veth12"])).toBe("127.0.0.1");
    expect(["127.0.0.1", "localhost", "::1", "[::1]"].some(isOpenBind)).toBe(false);
    expect(["0.0.0.0", "::", "192.168.1.2", "localhost.example"].every(isOpenBind)).toBe(true);
  });

  test("flags win over the environment, names add up", () => {
    const env = { CCTRACE_HOST: "0.0.0.0", CCTRACE_ALLOW_HOSTS: "a.example, b.example" } as unknown as NodeJS.ProcessEnv;
    expect(bindOptions({}, env)).toEqual({ host: "0.0.0.0", allowHosts: ["a.example", "b.example"] });
    expect(bindOptions({ host: "127.0.0.1", "allow-host": ["c.example"] }, env)).toEqual({ host: "127.0.0.1", allowHosts: ["c.example", "a.example", "b.example"] });
  });

  test("the macOS walk steps past a port something answers on", async () => {
    const bind = { host: "127.0.0.1", allowHosts: [] };
    expect((await bindTo({ port: server.port, bind }, 5, true)).port).not.toBe(server.port);
    expect((await bindTo({ port: server.port, bind }, 5, false)).port).toBe(server.port);
  });
});
